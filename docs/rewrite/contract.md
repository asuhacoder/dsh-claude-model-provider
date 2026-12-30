# Rewrite contract: `@asuha/dsh-claude-model-provider`

Baseline: origin/main `9c1265b` (version `0.1.0-next.12`), plus `tests/public-api.spec.ts` and its snapshots.
Every `file:line` below points to that baseline. A guard is written as `tests/<file>.spec.ts` › `<test title>`. Nested describes are joined with ›.
"Unguarded" means no test pins the rule. A rewrite must still keep it, or record an explicit decision to drop it.

---

## 1. Scope and enforcement

- **Scope.** This contract covers every behavior visible outside the package:
  - the DSH plugin contract and package surface
  - configuration, environment variables and the CLI
  - error codes and failure text that reach DSH or a user
  - the MCP tool naming, the model catalog and the on-disk state
  - the regressions fixed in PRs #57–#79

  Internal module structure is out of scope, except for the paths in §12.
- **The test suite is the spec.**
  - The rewrite is done when all of `tests/*.spec.ts` pass without weakening any assertion.
  - A test may move only when §12 lists its import path. In that case it moves with its assertions unchanged.
  - `pnpm test:ops` (`node --test ops/*.test.mjs scripts/*.test.mjs`) and `node scripts/check-pack.mjs` must also pass.
- **Public API pin.** `tests/public-api.spec.ts` has two tests:
  - `public API` › `keeps the runtime export names and kinds of the package entry` compares `Object.keys(src/index.ts)` and each kind with `tests/__snapshots__/public-api.runtime.json`. That file holds 107 names.
  - `public API` › `keeps the exported type surface of the package and client entries` compares the TypeScript surface of `src/index.ts` (144 exports) and `src/client/index.ts` (3 exports: `apply`, `inject`, `Section`) with `tests/__snapshots__/public-api.types.json`.

  Module paths are stripped from the type text. Moving code between files does not change the snapshot. Changing a name, kind or shape does. An object type from another package, such as the SDK `Options`, prints as its name, because its fields are that package's contract.
- **Do not regenerate snapshots to make a rewrite pass.** A snapshot diff is a contract change, and it needs the owner's sign-off.
- **No live claims.** Every guard listed here is a mock or unit test, so passing it is not live verification (repository `AGENTS.md`).

---

## 2. DSH plugin contract

### 2.1 Supported DSH range
Peer dependencies, verbatim (`package.json:100-105`):
- `@deepseek-ai/cordis`: `^4.0.4 || ~4.0.6-alpha.1`
- `@deepseek-ai/dsh-attachment`, `@deepseek-ai/dsh-llm`, `@deepseek-ai/dsh-subprocess` all use the same range:
  `>=0.3.0-rc.1 <0.3.1-0 || >=0.3.1-0 <0.3.2-0 || >=0.3.2-0 <0.3.3-0 || >=0.3.3-0 <0.3.4-0 || >=0.3.4-0 <0.3.5-0 || >=0.3.5-0 <0.3.6-0 || >=0.3.6-0 <0.3.7-0 || >=0.3.7-0 <0.3.8-0 || >=0.3.8-0 <0.3.9-0 || >=0.3.9-0 <0.4.0-0 || >=0.4.0-rc.1 <0.4.1-0 || >=0.4.1-0 <0.4.2-0 || >=0.4.2-0 <0.4.3-0 || >=0.4.3-0 <0.4.4-0 || >=0.4.4-0 <0.4.5-0 || >=0.4.5-0 <0.4.6-0 || >=0.4.6-0 <0.4.7-0 || >=0.4.7-0 <0.4.8-0 || >=0.4.8-0 <0.4.9-0 || >=0.4.9-0 <0.5.0-0`

  In effect this is dsh `0.3.0-rc.1` up to `<0.4.0-0`, plus `0.4.0-rc.1` up to `<0.5.0-0`, with prereleases included. The range is split into one band per patch line, because default npm semver admits a prerelease only through a comparator naming the same `x.y.z`. DSH 0.2 is no longer supported: the 0.3 attachment request target renamed `maxBytes`, so one build cannot serve both. DSH 0.3 stays in range: the 0.4 packages this plugin imports keep the same adapter, attachment-request, and subprocess call shapes.
  - Guard: `tests/doctor.spec.ts` › `dsh-claude-plugin doctor` › `validates the shipped dsh peer range accepts 0.3.x and 0.4.x prereleases under default npm semver`. It reads the range from `package.json`.

Runtime dependencies are exact pins (`package.json:107-113`):
- `@anthropic-ai/claude-agent-sdk` `0.3.286`
- `@modelcontextprotocol/sdk` `1.30.0`
- `node-pty` `1.2.0-beta.15`
- `yaml` `2.9.0`
- `@deepseek-ai/schemastery` `^3.18.5 || ~3.18.6-alpha.1`

The persisted `Binding.runtimeVersion` is `'sdk:0.3.286'` (`src/sessions/provider.ts:705`).

### 2.2 Server entry (`src/index.ts`)
- `name = '@asuha/dsh-claude-model-provider'` (:61). `inject = ['llm', 'subprocess', 'attachments']` (:62).
  - Guard: `tests/plugin.spec.ts` › `DSH plugin registration` › `declares all required services`.
- `apply(ctx, config)` (:318-359), in order:
  1. `resolveConfig(config)` (§4).
  2. `new SubscriptionProvider(ctx.subprocess, resolved, ctx.attachments, {logger: ctx.logger})`.
  3. `new AccountController(() => bridges.store, claudeCommand, {model: defaultModel}, {pending, retireIdle})`.
  4. `ctx.effect(() => () => { accounts.dispose(); return bridges.dispose() }, 'dsh-claude-plugin: bridge teardown')` (:332-338).
  5. `registerAccountUi(ctx, accounts)` registers the 7 RPC routes (§2.3).
  6. `ctx.inject(['commands'], scoped => scoped.effect(() => registerClaudeLoginCommand(commands)))` (§2.4).
  7. Image host-path mapper. It uses the optional `ctx.get('fs').processPathFromHostPath` when that is a function returning a string, and `undefined` otherwise.
  8. `ctx.llm.registerAdapter(['claude-sdk-local'], new ClaudeCodeAdapter(...))`.
  - Guards: `tests/plugin.spec.ts` › `DSH plugin registration` › `registers and disposes the Claude provider with its model catalog`. The test asserts:
    - providers `[{id:'claude-sdk-local', name:'Claude Subscription'}]`
    - an empty model list with `:memory:` state
    - `providerInfo('other')` gives `{id:'other', name:'other'}`
    - after dispose, the providers list is `[]`
- `ClaudeCodeAdapter` (:241-316):
  - `providerInfo(p)` returns `{id, name}` only for `claude-sdk-local`. Any other provider is delegated to `super`.
  - `listModels` first fires `refreshStaleModels()` without awaiting it. It then returns `accountModelCatalog(...)` when an account source exists, and `modelCatalog(defaultModel)` otherwise.
  - `resolveModel` uses `accountModelInfo` or `resolvedModelInfo` (§9).
  - `stream`:
    - Resolves the alias with `resolveClaudeModel(model, preferences default ?? config default)`, maps it with `listedModelId`, and runs `prepareDshRequest`.
    - Projects offloaded images to placeholder text via `offloadedImageText`.
    - Yields chunks.
    - **Exactly one terminal `finish` chunk.**
      - If the stream ends with no finish, the adapter raises `protocolError('Claude bridge completed without a terminal finish')`.
      - A throw before the finish becomes one `finish` chunk. Its kind is `{kind:'aborted', failure}` when the code is `CLAUDE_ABORTED`, and `{kind:'error', failure}` otherwise.
      - An error that is not a `ClaudePluginError` becomes `abortError` when the signal is aborted, and `transportError('unexpected Claude transport failure')` otherwise (:234-238).
    - Guard: `tests/plugin.spec.ts` › `DSH plugin registration` › `normalizes a synchronous SDK transport failure to one terminal finish`.

### 2.3 Account RPC routes (`src/ui/rpc.ts`)
- Registration goes through `ctx.inject(['connection'])` and `connection.fetch.register(route)`. Each route is a `scope.effect` labelled `'claude-sdk-local: ' + action` (:53-64). The code never registers a raw web route.
- Actions, in order (:4-12): `status`, `add`, `verify`, `login`, `remove`, `setDefault`, `setModel`.
- Route shape: method `claude-sdk-local.<action>`, path `/api/claude-sdk-local.<action>`, `methods: ['POST']`, `requestBody: 'buffered'`.
- HTTP checks run in this order, and each failure returns an empty body:

  | condition | status |
  |---|---|
  | method ≠ `POST` | `405` |
  | `content-type` media type ≠ `application/json` (parameters ignored) | `415` |
  | body text length > 8192 chars | `413` |
  | body is not JSON, or not a truthy object | `400` |

- Envelope in: `{type:'client-request', method:'claude-sdk-local.<action>', rpcId:string, payload}`.
- Envelope out, always HTTP 200 JSON: `{type:'server-response', rpcId, result}`.
  - `rpcId` is the request's string id, or `'invalid'` when the id is missing.
  - Success: `result = {ok:true, value: await controller.execute(action, payload)}`.
  - Failure: `result = {ok:false, error:{code, message: code, details:{}}}`. **The message equals the code**, so no free text is ever returned.
  - A wrong `type`, a mismatched `method`, or a missing `rpcId` gives code `INVALID_ENVELOPE`.
  - A thrown `RouteBlocked` gives its `.code`. Any other throw gives `ACCOUNT_OPERATION_FAILED`.
- Controller payload codes (`src/ui/controller.ts:110-180`):
  - `INVALID_PAYLOAD`
  - `INVALID_ALIAS` (alias `^[A-Za-z0-9_-]{1,48}$`)
  - `INVALID_PROFILE`
  - `MODEL_CAPABILITY_UNAVAILABLE`
  - `ACCOUNT_NOT_FOUND`
  - `ACCOUNT_BUSY` (remove while a reservation exists)
  - `ACCOUNT_NOT_READY` (setDefault on a `DISABLED` account)
  - `ALIAS_IDENTITY_CHANGED`
  - `UNKNOWN_ACTION`

  `setModel` writes `preferences/default-model`.
- `login` payload ops (`src/login-view.ts`):
  - `open {attempt, alias, profile, extraUsageOff}`
  - `paste {attempt, alias, profile, code}`
  - `read {alias, profile}`
  - `close`
- Guards:
  - `tests/account-management.spec.ts` › `validates authenticated host RPC envelopes and returns only redacted errors`
  - `tests/account-management.spec.ts` › `blocks invalid inputs, active removal/login, alias identity replacement and invalid models`
  - `tests/login-exchange.spec.ts` › `login payload parsers` › `parses open, paste, close, and read without keeping a rejected code`

### 2.4 `claude-login` command (`src/login-command.ts:26-33`)
- Definition: `{name:'claude-login', description:'Log a Claude account back in from this chat', input:{hint:'account alias or profile path'}}`.
- The handler returns `{kind:'success'}`. When the raw input fails `parseLoginLabel`, it returns `{kind:'error', text:'INVALID_PAYLOAD'}`.
- Login-required text: `` `SUBSCRIPTION_LOGIN_REQUIRED: <label> · /claude-login <label>` `` (`src/login-view.ts:168-174`).
- Guards:
  - `tests/plugin.spec.ts` › `DSH plugin registration` › `registers /claude-login when the commands service appears`
  - `tests/login-exchange.spec.ts` › `login payload parsers` › `round-trips the login-required label and ignores every other code`

### 2.5 `cordis.patch.yml`
Verbatim:
```yaml
- insert:
    - id: llm-claude-sdk-local
      name: "@asuha/dsh-claude-model-provider"
```
- `package.json` `dsh`:
  - `bundle.patch: "./cordis.patch.yml"`
  - `client: {platform:"web", inject:["@deepseek-ai/dsh-client-ui-renderer","@deepseek-ai/dsh-client-ui-settings"]}`
- Guards:
  - `tests/bundle.spec.ts` › `installable DSH bundle` › `publishes the expected entry points and bundle declaration`
  - `tests/bundle.spec.ts` › `installable DSH bundle` › `adds only the adapter row and preserves the selected model`

### 2.6 Client entry (`./client` → `lib/client.js`)
- Build:
  - `scripts/build-client.mjs` bundles `src/client/index.ts` as browser CJS, with `react` external.
  - The banner wraps the bundle in `window.__ModuleLoader__.load({id:"@asuha/dsh-claude-model-provider", factory:…})`.
- Exports: `apply`, `inject = ['slots', 'connection', 'locale']` (`src/client/index.ts:119`), and `Section`.
- Locale: each dictionary is registered with `locale.register('claude-subscription', id, dict)` inside `ctx.effect`. The namespace is `NS = 'claude-subscription'` (`src/client/messages.ts:1`).
- The 3 slots (`src/client/index.ts:270-305`). Each is registered via `slots.inject(name, () => slots.register(opts, Component))`, with `locale: NS` and `inject: () => ({rpc: connection.rpc})`:

  | slot | key fields | component |
  |---|---|---|
  | `settings.section` | `id:'claude-sdk-local'`, `order:91`, `label: () => t('title')` | `Section` |
  | `conversation.chat.commandview` | `key:'claude-login'` | `ClaudeLoginCard` |
  | `conversation.chat.turnTail` | `id:'claude-login'` | `ClaudeLoginTail` |

- RPC call: `connection.rpc.call('/api', 'claude-sdk-local.' + action, payload)`. On `!ok`, the UI shows `result.error.message`, which is the code.
- Guards:
  - `tests/client.spec.ts` › `renders local account management, honest unknowns and user-driven controls`
  - `tests/client.spec.ts` › `renders the same account fixture in Simplified Chinese`
  - `tests/turn-error-host.spec.ts` › `keeps the host row and adds the re-login panel under a login-required turn`
  - `tests/turn-error-host.spec.ts` › `adds nothing under a turn that is still open or ended without an error`
  - `tests/login-panel.spec.ts` (8 tests), e.g. › `opens the login page once, keeps the address out of storage and errors, and polls`

---

## 3. Package surface (`package.json`)

| field | value |
|---|---|
| `name` / `version` / `type` / `license` | `@asuha/dsh-claude-model-provider` / `0.1.0-next.12` / `module` / `MIT` |
| `bin` | `{"dsh-claude-model-provider": "./lib/provider-cli.js"}`: esbuild ESM bundle (node22), chmod 755. Externals: claude-agent-sdk, `@modelcontextprotocol/sdk/*`, yaml, node-pty. `__DSH_CLI_PEER_VERSIONS__` is injected at build time. |
| `main` / `types` | `./lib/index.js` / `./lib/index.d.ts` |
| `exports` | `"."`: `{types: ./lib/index.d.ts, import: ./lib/index.js, default: ./lib/index.js}`; `"./package.json"`; `"./client"`: `{types: ./lib/client/index.d.ts, default: ./lib/client.js}` |
| `files` | `lib/`, `cordis.patch.yml`, `AUTHORS.md`, `README.md`, `LICENSE`, `THIRD_PARTY_NOTICES.md`, `README.ja.md`, `README.zh.md`, `CHANGELOG.md`, `RELEASE_STATUS.md`, `COMPLIANCE.md`, `CAPABILITY_REPORT.json`, `compatibility.lock.json`, `IMPLEMENTATION_REPORT.md`, `BOOTSTRAP_CHECKLIST.md`, `PRIVACY.md`, `SECURITY.md`, `docs/`, `ops/incident-runbook.md`, `ops/repair-runbook.md` |
| `engines.node` | `^22.19.0 \|\| >=24.0.0`. Required for `node:sqlite` `DatabaseSync`. |
| `publishConfig` | `{access: public, tag: next, provenance: true}` |

- `docs/` is in `files`, so this contract ships in the tarball. That is accepted, and `check-pack.mjs` allows it.
- **Public API.** The snapshots are authoritative. The runtime entry re-exports `errors`, `models`, `bridge`, `content`, `diagnostics`, `doctor`, `input`, `output`, `process`, `replay`, `pending-tools`, `tool-server`, `usage`, `json` and `profile-verifier` (`src/index.ts:45-59`). It also exports `name`, `inject`, `apply`, `Config`, `resolveConfig`, `ClaudeCodeAdapter`, the `DEFAULT_*` constants, `MAX_TIMER_DELAY_MS` and `EXECUTABLE_POLICIES`. Notable runtime exports used by scripts:
  - `BridgeManager`, `defaultQueryFactory`, `degradedReplayText`
  - `runDoctor`, `resolveDoctorExecutable`, `sdkEnvironment`
  - `MCP_ALWAYS_LOAD_META`, `taggedValue`, `verifyProfileTransition`
- Guards:
  - `tests/public-api.spec.ts` (both tests)
  - `tests/bundle.spec.ts` › `installable DSH bundle` › `publishes the expected entry points and bundle declaration`
  - `scripts/check-pack.mjs`

---

## 4. Configuration (`src/index.ts:96-130`, validation :152-232)

`Config` is a schemastery schema. `resolveConfig` returns a **frozen** `ResolvedConfig`, and `passEnv` is frozen too.

| option | default | bounds |
|---|---|---|
| `claudeCommand` | `'claude'` | string, min length 1; then `validateCommand` |
| `executablePolicy` | `'host-only'` | `'host-only' \| 'host-then-bundled' \| 'bundled-only'` |
| `defaultModel` | `'opus'` | min 1; `validateModelId(_, 'defaultModel')`; `resolveClaudeModel('default', _)` |
| `sessionIdleMs` | `900000` | `Number.MIN_VALUE`..`2147483647` |
| `toolRoundTripTimeoutMs` | `1800000` | `Number.MIN_VALUE`..`2147483647` |
| `shutdownGraceMs` | `5000` | `Number.MIN_VALUE`..`2147483647` |
| `passEnv` | `[]` | string[]; ≤64 names; see messages below |
| `debug` | `false` | boolean |
| `profileRef` | `'default'` | string (`'default'` or an absolute `CLAUDE_CONFIG_DIR`) |
| `portableColdStart` | `false` | boolean |
| `maxGenerations` | `50` | 1..1000 |
| `sessionMaxGenerationsFile` | `''` | `''` or an absolute path |
| `maxSessionGenerations` | none in the schema; resolved `?? maxGenerations` | 1..1000 |
| `stateDirectory` | `''` (means `defaultStateDirectory()`) | string; **not** checked for absoluteness at runtime |
| `requestTimeoutMs` | `600000` | 1..2147483647 |
| `queueTimeoutMs` | `120000` | 1..2147483647 |
| `maxReplayBytes` | `4194304` (`MAX_DEGRADED_REPLAY_BYTES`, `src/replay.ts:12`) | 1024..67108864 |

Every validation error is a `ClaudePluginError` with code `CLAUDE_INVALID_CONFIG`. Its message is prefixed `dsh-claude-plugin: `. The messages are:
- `` `configuration schema validation failed: <schemastery message | 'unknown validation error'>` ``. A non-Error throw, or an empty message, gives `unknown validation error`.
- `` `defaultModel is invalid: <inner message>` ``
- `claudeCommand must contain no surrounding whitespace or NUL bytes`
- `claudeCommand must be an absolute path or a bare executable name` (raised when the value contains `/` or `\` and is not absolute)
- `passEnv may contain at most 64 names`
- `` `passEnv[<i>] must be a portable environment-variable name` `` (`^[A-Za-z_][A-Za-z0-9_]*$`)
- `` `passEnv[<i>] is security-sensitive and cannot be forwarded` `` (upper-cased `DSH_*` prefix, or `SENSITIVE_ENV_PATTERN`)
- `` `passEnv contains duplicate name "<x>"` `` (case-insensitive; the name is `JSON.stringify`ed)
- `sessionMaxGenerationsFile must be empty or an absolute path`

The inner model-id messages (`src/models.ts:67-100`, code `CLAUDE_INVALID_MODEL`) are:
- `<label> must be a non-empty string`
- `<label> must not contain surrounding whitespace`
- `<label> must be at most 256 characters and contain no control characters` (code points ≤31 or 127)
- `defaultModel must resolve the default alias to a concrete Claude model`

Guards:
- `tests/config.spec.ts` › `configuration` › `exposes schema defaults and resolves an immutable config`
- `tests/config.spec.ts` › `configuration` › `normalizes a non-Error schema throw without exposing config values`
- `tests/session-generations.spec.ts` › `per-session maxGenerations override` › `rejects a relative sessionMaxGenerationsFile`

---

## 5. Environment variables

| name | where | purpose | default / rule |
|---|---|---|---|
| `DSH_HOME` | `src/storage/paths.ts:5`, `src/cli-state.ts:32` | root of the state dir and of the profiles root | `~/.dsh`. State is `$DSH_HOME/claude-sdk-local`; profiles are `$DSH_HOME/profiles` |
| `CLAUDE_CONFIG_DIR` | written: `src/bridge.ts:152-156`, `src/process.ts:189-191`, `src/auth/official.ts:41` | Claude profile dir for the SDK child and for `auth status` | set only when `profileRef !== 'default'`. **The ambient value is always dropped** (`src/process.ts:53`) |
| `CLAUDE_AGENT_SDK_CLIENT_APP` | `src/process.ts:65` | client identity | always `dsh-claude-plugin/0.1.0` |
| `CLAUDE_AGENT_SDK_VERSION`, `CLAUDE_CODE_ENTRYPOINT` | `src/process.ts:13-17` | SDK-set facts that pass through | passed as is |
| `CLAUDE_CODE_MAX_OUTPUT_TOKENS` | written: `src/bridge.ts:153`; filter: `src/process.ts:44-50` | output cap | written from the request `maxTokens` (`1..128000`, else `Claude maxTokens must be an integer between 1 and 128000`, `src/input.ts:125`). An ambient value passes only if it matches `^[1-9]\d*$` and is ≤128000 |
| `CLAUDE_RUNTIME_ENV` (exported list) | `src/process.ts:20-30` | names forwarded to the child | `APPDATA HOME HOMEDRIVE HOMEPATH LOCALAPPDATA LOGNAME USER USERNAME USERPROFILE`, plus `passEnv` |
| `PATH SystemRoot WINDIR TEMP TMP TMPDIR` | `src/process.ts:180-191` | kept at spawn | every other ambient key is set to `undefined`. `DSH_*` and `SENSITIVE_ENV_PATTERN` matches are always dropped (:54) |
| `auth status` allowlist | `src/auth/official.ts:24-39` | env for `claude auth status` | `HOME USERPROFILE APPDATA LOCALAPPDATA HOMEDRIVE HOMEPATH PATH SystemRoot USER LOGNAME TMPDIR TEMP TMP`, plus `CLAUDE_CONFIG_DIR` |
| billing guard | `src/auth/official.ts:11-16` | refuses non-subscription billing | regex `^(ANTHROPIC_API_KEY\|ANTHROPIC_AUTH_TOKEN\|ANTHROPIC_BASE_URL\|CLAUDE_CODE_OAUTH_TOKEN\|CLAUDE_CODE_USE_(BEDROCK\|VERTEX\|FOUNDRY)\|ANTHROPIC_FOUNDRY_BASE_URL\|CLAUDE_CODE_API_KEY_HELPER)$/i`. A value other than `''`, `'0'` or `'false'` raises `BILLING_ENV_CONFLICT` |
| `USER` / `LOGNAME` | `src/login-install.ts:71` | macOS Keychain account | falls back to `os.userInfo()` |
| `HOME` (via `homedir()`) | `src/login-install.ts:23` | default profile `~/.claude` | |
| `TMPDIR` (via `tmpdir()`) | `src/ui/controller.ts:244` | login staging `dsh-claude-login-*` | also set as `CLAUDE_CONFIG_DIR` and `CLAUDE_SECURESTORAGE_CONFIG_DIR` for `claude auth login --claudeai` |
| full `process.env` | `src/doctor.ts:366`, `src/doctor-runtime.ts:136,175` | doctor executable resolution and probe | unfiltered |

There are no test-hook environment variables.

Guards:
- `tests/process.spec.ts` › `managed Claude process adapter` › `forwards only SDK facts and explicitly allowed safe names`
- `tests/process.spec.ts` › `managed Claude process adapter` › `supplies only non-secret identity/home facts needed by the authenticated CLI`
- `tests/process.spec.ts` › `managed Claude process adapter` › `resolves the default profile like the auth check, ignoring an ambient CLAUDE_CONFIG_DIR`
- `tests/official-auth.spec.ts` › `isolates profile environment and rejects billing conflicts without leaking values`
- `tests/bridge.spec.ts` › `per-session Claude bridge` › `applies maxTokens at process start and rebuilds when that limit changes`

---

## 6. CLI

### 6.1 Bin `dsh-claude-model-provider` (`src/provider-cli.ts`)
- **Entry.** It runs only when `isCliEntrypoint(import.meta.url, argv[1])` matches. That function compares realpaths and returns `false` on any realpath error (`src/entrypoint.ts`). The process sets `process.exitCode = await runProviderCli(argv.slice(2))`.
- **Output.** Always `console.log(JSON.stringify(x, null, 2))` on stdout. The only exception is the login URL, which goes to stderr.
- **Global flags.**
  - `--claude <exe>` (default `claude`)
  - `--state <dir>`
  - `--dsh-profile <name>`
  - `flag()` in provider-cli does not check values. Only `resolveCliState` checks `--state` and `--dsh-profile`: a missing value, or one starting with `--`, raises `CLI_OPTION_VALUE_REQUIRED`.
- **State resolution.** Only for `doctor`, `accounts`, `explain-route` and `diagnostics` (`src/cli-state.ts:19-75`). The order is:
  1. `--state`, used verbatim.
  2. `--dsh-profile`.
  3. The profile inferred from the cwd, then from the module path, under `$DSH_HOME/profiles/<p>/`.
  4. The default state dir.

  For a profile:
  - The name must match `^[a-zA-Z0-9_-]+$`, else `INVALID_DSH_PROFILE`.
  - The lookup runs `dsh --profile <p> --dump-config` (15 s timeout, 8 MiB buffer), parses it as strict YAML with unique keys, and requires exactly one row with `id === 'llm-claude-sdk-local'`.
  - `config.stateDirectory` that is `undefined` or `''` gives the default dir. A non-absolute value fails.
  - Any failure raises `PROFILE_STATE_UNRESOLVED`, with no fallback.
  - Guard: `tests/interruption-regression.spec.ts` › `interruption regressions` › `resolves CLI state from the composed profile and refuses ambiguous failure`.

Subcommands (`src/provider-cli.ts:113-203`):

| invocation | behavior | output / exit |
|---|---|---|
| `doctor --recover` | `recoverStateLock(state)` | `{status:'STALE_LOCK_RECOVERED'\|'NO_STALE_LOCK'}`, exit 0 |
| `doctor [--model m]` | `runDoctor({claudeCommand, live:'never', model: m ?? 'opus', timeoutMs:30000})` | `{status:'PASSED'\|'FAILED', live:false, report}`; exit 1 iff `report.overall==='fail'` |
| `doctor --live --extra-usage-off [--budget-generations N] [--model m]` | `N` (default `1`) must be an integer 1..12, else `INVALID_LIVE_BUDGET`. Without `--extra-usage-off`: `EXTRA_USAGE_OFF_UNCONFIRMED`. Then `officialStatus(command, 'default')`, then doctor with `live:'always'` | same shape with `live:true` |
| `accounts` / `accounts list` | opens the store **read-only** | `{...controller.status(), stateDirectory}` |
| `accounts <action> <alias> [--profile p] [--extra-usage-off]` | missing alias raises `ALIAS_REQUIRED`; runs `controller.execute(action, {alias, profile?, extraUsageOff})` | `status()` JSON |
| `accounts <action> <alias> --login [--profile p] [--extra-usage-off]` | interactive: `open` with a random UUID attempt; polls `read` every 200 ms while the phase is `opening`/`finishing`; on `needs_code` writes `authorizeUrl + '\n'` to **stderr** and reads one stdin line as the code (`paste`), then polls again. Phase `failed` raises `RouteBlocked(failureCode)`. `--profile ''` gives `default`. | `status()` JSON (the URL never appears in stdout) |
| `explain-route [session-key]` | read-only. With a key: that binding or `[]`; without: all bindings by key | array of bindings with `identity` cut to 12 chars |
| `diagnostics export --redacted` | read-only | `{schema:1, accounts:[{id: hash(identity).slice(0,16), state, quotaKnown: windows.length>0}], bindings: <count>, containsCredentials:false}` |
| anything else (including no args) | help; no state is resolved or opened | `{commands:[…], options:['--state <private-directory>','--dsh-profile <profile-name>','--claude <official-executable>']}`, exit 0 |

The help `commands` list, verbatim (:186-197):
- `doctor --offline`
- `doctor --recover`
- `doctor --live --extra-usage-off --budget-generations 1`
- `accounts add <alias> [--profile <absolute-path>] [--login] --extra-usage-off`
- `accounts list --json`
- `accounts verify <alias>`
- `accounts remove <alias>`
- `accounts setDefault <alias>`
- `explain-route [session-key]`
- `diagnostics export --redacted`

Errors (:205-216) print `{status, code}`:

| error | status | code | exit |
|---|---|---|---|
| `RouteBlocked` | `BLOCKED` | its code | 2 |
| `Error` whose message starts `STATE_IN_USE` | `BLOCKED` | `STATE_IN_USE` | 2 |
| anything else | `FAILED` | `COMMAND_FAILED` | 1 |

The store is closed in `finally`.

Guards:
- `tests/account-management.spec.ts`:
  - › `runs CLI account and diagnostic operations without executing on import`
  - › `prints help without resolving a profile or opening its state`
  - › `separates offline doctor, guarded live doctor, recovery and diagnostic failure`
- `tests/login-session.spec.ts`:
  - › `prints the authorize url once on the cli and leaves it out of the status json`
  - › `verifies a cli login that exits before asking for a code`
  - › `fails accounts add --login with STATE_IN_USE before a child exists`
- `tests/state-lock.spec.ts` › `doctor --recover` (2 tests)
- `tests/state-scale.spec.ts` › `explain-route reads one session and diagnostics counts bindings`

### 6.2 `src/cli.ts` (not bound to any bin)
- `runCli`, whose HELP starts `dsh-claude-plugin <ver>`. It has two commands:
  - `doctor`, with flags `--command --policy --model --timeout-ms --live --no-live --json -h`
  - `verify-profile --before --installed [--removed] [--json]`
- `--version`/`-V` prints the version.
- Text output: `dsh-claude-plugin doctor: <OVERALL>`, then ``Action: run `claude auth login`, then repeat this doctor command.`` when auth is absent.
- Usage errors go to stderr as `dsh-claude-plugin: <msg>`, exit 2. Examples:
  - `--live and --no-live are mutually exclusive`
  - `--timeout-ms must be an integer`
  - `verify-profile requires --before and --installed dump paths`
  - `unknown command "<x>"`
- `lib/cli.js` must ship, because `check-pack.mjs` requires it (§12).
- Guards: `tests/cli.spec.ts` › `doctor CLI` (10 tests), e.g. › `recognizes a package-manager symlink as the executable entrypoint` and › `returns usage errors without throwing or leaking file contents`.

---

## 7. Error codes

### 7.1 `CLAUDE_ERROR_CODES` (`src/errors.ts:5-30`)
- Codes:
  - `CLAUDE_ABORTED`, `CLAUDE_AUTHENTICATION_FAILED`, `CLAUDE_COLD_REPLAY_UNSUPPORTED`
  - `CLAUDE_EXECUTABLE_NOT_FOUND`, `CLAUDE_INVALID_CONFIG`, `CLAUDE_INVALID_MODEL`, `CLAUDE_INVALID_PROVIDER`
  - `CLAUDE_IN_FLIGHT_RECOVERY_UNSUPPORTED`, `CLAUDE_MODEL_NOT_FOUND`, `CLAUDE_MODEL_REFUSAL`, `CLAUDE_PROTOCOL_ERROR`, `CLAUDE_RATE_LIMITED`
  - `CLAUDE_MAX_TURNS`, `CLAUDE_MAX_BUDGET`, `CLAUDE_STRUCTURED_OUTPUT_RETRIES`, `CLAUDE_EXECUTION_FAILED`, `CLAUDE_INVALID_REQUEST`
  - `CLAUDE_TOOL_PROTOCOL_ERROR`, `CLAUDE_TOOL_TIMEOUT`, `CLAUDE_TRANSPORT_ERROR`, `CLAUDE_TRANSPORT_NOT_IMPLEMENTED`
  - `CLAUDE_UNSUPPORTED_INPUT`, `CLAUDE_USAGE_EPOCH_RESET`
  - plus `imageOffloadRequired: IMAGE_OFFLOAD_REQUIRED_CODE` from `@deepseek-ai/dsh-llm`, which carries `failure.offloadImages`
- `ClaudePluginError extends LlmError`: `message = 'dsh-claude-plugin: ' + msg` and `name = 'ClaudePluginError'`. It reaches DSH as `finish.reason.failure = {code, message}`, with kind `aborted` for `CLAUDE_ABORTED` and `error` otherwise.
- The diagnostics fallback code is `CLAUDE_UNEXPECTED_ERROR` (`src/diagnostics.ts:103`).
- Factories: `invalidConfig`, `claudeError`, `abortError` (`Claude generation was aborted`), `unsupportedInput`, `imageOffloadRequired(msg, n)`, `coldReplayUnsupported`, `inFlightRecoveryUnsupported`, `protocolError`, `transportError`, `toolProtocolError`, `toolTimeout`, and `transportNotImplemented(model)`. The last gives ``Claude transport is not implemented yet for model "<m>"; install a release containing the managed SDK transport milestone``.

SDK mapping (`src/output.ts:25-114`):

| SDK signal | code | message |
|---|---|---|
| error `authentication_failed`, `oauth_org_not_allowed`, `account_on_hold`, `billing_error`, `verification_required`, `cloud_credential_error` | `CLAUDE_AUTHENTICATION_FAILED` | ``Claude Code authentication or account access failed; run `claude auth login` and retry`` |
| `model_not_found` | `CLAUDE_MODEL_NOT_FOUND` | `Claude Code rejected the selected model` |
| `rate_limit` | `CLAUDE_RATE_LIMITED` | `Claude Code rate limit was reached` |
| `invalid_request` | `CLAUDE_INVALID_REQUEST` | `Claude Code rejected the request; check model capacity and request controls` |
| result `error_max_turns` / `error_max_budget_usd` / `error_max_structured_output_retries` / `error_during_execution` | `CLAUDE_MAX_TURNS` / `_MAX_BUDGET` / `_STRUCTURED_OUTPUT_RETRIES` / `_EXECUTION_FAILED` | `<description> (SDK subtype=<s>, turns=<n>, errorCount=<k>)` (:77) |
| other error result | `CLAUDE_TRANSPORT_ERROR` | `Claude Code ended the turn with <error \| an unknown execution error>` |
| refusal / `fallback` block | `CLAUDE_MODEL_REFUSAL` | `Claude declined this request[ (refusal category: <c>)][: <explanation>]` (:113) |
| executable lookup | `CLAUDE_EXECUTABLE_NOT_FOUND` | `could not resolve configured Claude executable "<cmd>"` (`src/process.ts:135`) |

Guards:
- `tests/output.spec.ts` › `Claude output translation` › `maps max output tokens and authentication errors to stable finishes`
- `tests/output.spec.ts` › `Claude output translation` › `maps model, rate-limit, and generic SDK errors`
- `tests/output.spec.ts` › `Claude model refusal` › `ends the turn as a visible refusal on %s`
- `tests/process.spec.ts` › `managed Claude process adapter` › `emits normalized spawn errors and preserves aborted executable lookup`

### 7.2 Routing and account codes (`RouteBlocked`, `src/routing/types.ts:63-73`)
- **Shape.** `RouteBlocked(code, retryAt?, {cause})`.
- **Session provider path** (`src/sessions/provider.ts:723-788`). A provider failure becomes:
  - `finish {kind: 'aborted' | 'error', failure: {code, message, offloadImages?, providerRetryAfterMs?}}`
  - kind `aborted` only when the request signal was aborted and the request timeout did not fire.
- **`code`**:
  - the timeout code (`REQUEST_DEADLINE` or `QUEUE_DEADLINE`) when the request timeout fired
  - else the `RouteBlocked` code
  - else a string `error.code`
  - else `SUBSCRIPTION_PROVIDER_FAILED`
- **`providerRetryAfterMs`**: `retryAt - now`, present only when `retryAt < Number.MAX_SAFE_INTEGER`, the value is finite and `> 0`.
- **`offloadImages`**: copied from an `LlmError` failure.
- **`message`** comes from `publicFailureMessage(error, code, detail)` (`src/errors.ts:97-110`), checked in this order:
  1. `QUEUE_DEADLINE` → `Claude account/session queue wait exceeded queueTimeoutMs; retry when capacity is available`
  2. `REQUEST_DEADLINE` → `Claude generation exceeded requestTimeoutMs; completed DSH tool results are retained`
  3. `OUTCOME_UNKNOWN` → `A prior DSH tool has no completion receipt; verify its outcome before continuing`
  4. a `ClaudePluginError` → its own message, `slice(0, 1024)`
  5. `SUBSCRIPTION_LOGIN_REQUIRED` with an `accountLabel` → `SUBSCRIPTION_LOGIN_REQUIRED: <visible label> · /claude-login <visible label>`
  6. otherwise `<code>`. When the error is not a `RouteBlocked`, the result is `<code>: <summarizeUnclassified detail>`. SDK and OS exception text never crosses.
- Guards:
  - `tests/subscription-provider.spec.ts` › `subscription provider request boundary` › `preserves a quota error after its retry time elapses without emitting an invalid zero delay`
  - › `keeps a future quota retry delay positive and valid for DSH`
  - › `reports the image count DSH must offload so the harness can recover the turn`
  - `tests/subscription-provider.spec.ts` › `subscription provider failure evidence` › `names an unclassified exception and stores payload-free evidence under the request id`
  - `tests/provider-control.spec.ts` › `request isolation and controlled migration` › `reports queue expiry separately and leaves the predecessor running`

| area | codes (file:line) |
|---|---|
| routing (`src/routing/router.ts`) | `POOL_UNAVAILABLE`:124, `ESTIMATE_PROBE_IN_FLIGHT`:141, `BOUND_ACCOUNT_UNAVAILABLE`:172/294/305/313, `MODEL_CAPABILITY_UNAVAILABLE`:174/326, `BOUND_ACCOUNT_COOLDOWN`:186, `SESSION_BUSY`:192/335, `ACCOUNT_QUEUE`:197, `UNSAFE_MIGRATION`:282/331, `OUTCOME_UNKNOWN`:285, `QUOTA_MIGRATION_UNCONFIRMED`:296, `CAPABILITY_MIGRATION_UNCONFIRMED`:315, `STALE_GENERATION`:356, `SUBSCRIPTION_LOGIN_REQUIRED` (`subscriptionLoginRequired`, types.ts:89) |
| control (`src/routing/control.ts`) | `ABORTED`:8/31/34, `PROVIDER_CIRCUIT_OPEN`:81 |
| session provider (`src/sessions/provider.ts`) | `UNSUPPORTED_SYSTEM_CONTENT`:42, `EXTRA_USAGE_DETECTED`:126, `SDK_RETRY_BUDGET_EXHAUSTED`:153, `PROVIDER_CLOSED`:209, `REQUEST_DEADLINE`:373, `QUEUE_DEADLINE`:390, `ATTEMPT_BUDGET_EXHAUSTED`:523/722, `EXTRA_USAGE_OFF_UNCONFIRMED`:554, `ACCOUNT_STATE_CHANGED`:559, `MISSING_TERMINAL`:696, `SUBSCRIPTION_PROVIDER_FAILED`:685/743 |
| auth (`src/auth/official.ts`) | `PROFILE_MUST_BE_ABSOLUTE`:23, `SUBSCRIPTION_AUTH_REQUIRED`:92, `STABLE_SUBSCRIPTION_IDENTITY_UNAVAILABLE`:93, `AUTH_STATUS_INVALID_OUTPUT`:132, `AUTH_STATUS_TIMEOUT`, `AUTH_STATUS_COMMAND_FAILED`, `BILLING_ENV_CONFLICT`:148, `IDENTITY_CHANGED`:219, `INVALID_ALIAS`:242, `EXTRA_USAGE_OFF_UNCONFIRMED`:260, `PROFILE_IDENTITY_CHANGED`:272 |
| login (`login-view`, `login-exchange`, `login-install`, controller) | `INVALID_PAYLOAD`, `INVALID_ALIAS`, `INVALID_PROFILE`, `PROFILE_MUST_BE_ABSOLUTE`, `LOGIN_CODE_REJECTED`, `LOGIN_NOT_READY`, `LOGIN_INCOMPLETE`, `LOGIN_CANCELLED`, `PROFILE_LOGIN_BUSY`, `LOGIN_NOT_COMMITTED`, `ALIAS_IDENTITY_CHANGED`, `ACCOUNT_NOT_FOUND`, `ACCOUNT_BUSY`, `ACCOUNT_NOT_READY`, `UNKNOWN_ACTION` |
| RPC envelope | `INVALID_ENVELOPE`, `ACCOUNT_OPERATION_FAILED` |
| CLI | `CLI_OPTION_VALUE_REQUIRED`, `INVALID_DSH_PROFILE`, `PROFILE_STATE_UNRESOLVED`, `INVALID_LIVE_BUDGET`, `ALIAS_REQUIRED`, `STATE_IN_USE`, `COMMAND_FAILED` |
| store and lock (plain `Error` messages) | `STATE_IN_USE[: close the other writer; doctor recovery requires a confirmed dead PID]`, `UNSUPPORTED_STATE_SCHEMA`, `INVALID_USAGE_COUNTER`, `RECOVERY_LOCK_UNREADABLE`, `RECOVERY_LOCK_INVALID`, `RECOVERY_OWNER_CHANGED` |
| pending tools / ledger | `TOOL_RECEIPT_UNMATCHED`, `TOOL_ARGUMENT_MISMATCH`, `TOOL_ALREADY_PROPOSED`, `SDK_COMPACTION_REQUIRES_DSH_RESYNC`, `TAG_RESOLVE_FAILED` |
| profile verifier / benchmark / doctor | `PROFILE_*` (`src/profile-verifier.ts`), `P0_*`/`P1_*`/`P2_*` (`src/benchmark.ts`); reply sentinel `DSH_CLAUDE_DOCTOR_OK` (`src/doctor-runtime.ts:23`) |

- **Migration reasons** (`src/sessions/provider.ts:48-53`):
  - `BOUND_ACCOUNT_COOLDOWN` → `quota`
  - `BOUND_ACCOUNT_UNAVAILABLE` and `SUBSCRIPTION_LOGIN_REQUIRED` → `unavailable`
  - `MODEL_CAPABILITY_UNAVAILABLE` → `capability`
- **SDK failure classes** (:77): `quota|auth|suspended|request|server|temporary|billing`.
- **Account states** (`src/routing/types.ts:1-3`): `READY DRAINING COOLDOWN AUTH_REQUIRED LOGIN_REQUIRED SUSPENDED DISABLED`.
- Guards: `tests/routing.spec.ts`, `tests/subscription-provider.spec.ts`, `tests/provider-control.spec.ts`, `tests/account-management.spec.ts`, `tests/official-auth.spec.ts`, and `tests/login-*.spec.ts` (titles in §11).

---

## 8. MCP tool bridge (`src/tool-server.ts`, `src/bridge.ts:147-175`)

### Constants
- `DSH_MCP_SERVER_NAME = 'dsh'` (:15)
- `DSH_MCP_TOOL_PREFIX = 'mcp__dsh__'` (:16)
- `CLAUDE_TOOL_USE_ID_META = 'claudecode/toolUseId'` (:17)
- `MCP_ALWAYS_LOAD_META = 'anthropic/alwaysLoad'` (:18)
- `MCP_HANDLER_REGISTRATION_TIMEOUT_MS = 30_000` (`src/pending-tools.ts:11`). A handler that is late within 30 s is accepted. Past 30 s the call fails with `toolProtocolError('Claude MCP handlers did not register before the tool boundary')` (:198-200). Abort or a recorded failure ends the wait at once. There is no retry (#60).

### Server and SDK options
- `McpServer` identity is `{name:'dsh-claude-plugin', version:'0.1.0'}`, with `tools.listChanged: true`. The SDK config is `{type:'sdk', name:'dsh', instance}`.
- SDK options:
  - `allowedTools: ['mcp__dsh__*']`, `mcpServers: {dsh: …}`
  - `permissionMode: 'dontAsk'`, `persistSession: true`, `plugins: []`, `hooks: {}`
  - `settings: {disableAllHooks, fastMode:false, autoMemoryEnabled:false, autoCompactEnabled:false, fallbackModel:[]}`
  - `managedSettings.disableAllHooks`
  - `includePartialMessages: true`, `promptSuggestions: false`, `maxTurns` (§11, #74)
  - **The native tool list is empty.**

### DSH → MCP
- Each tool keeps its DSH name. `inputSchema` is the canonical JSON of its parameters, and `_meta: {'anthropic/alwaysLoad': true}` is set.
- Errors:
  - `DSH tool name must not be empty`
  - `DSH tool catalog repeats name "<x>"`
  - `DSH tool "<x>" has an invalid MCP schema`
- A fingerprint change bumps the catalog generation and calls `sendToolListChanged`. A change while calls are pending fails with `DSH tool catalog changed while Claude tool calls were pending`.

### MCP → DSH
- `dshToolName` strips `mcp__dsh__`.
- A name without the prefix fails with ``Claude emitted non-DSH tool "<n>" while native tools were disabled``. An empty name after the prefix fails with `Claude emitted an empty DSH MCP tool name`.
- An unknown tool returns `{content:[{type:'text', text:'Error: No such tool available: <name>'}], isError:true}` (:92).
- A missing `_meta['claudecode/toolUseId']` fails with `Claude MCP request omitted its provider tool-use ID` (:98).
- A closed server fails with `DSH MCP tool server is closed` or `… was closed`.

### Replay naming (#76)
- Degraded replay names tool calls `mcp__dsh__<name>`.
- `DEGRADED_REPLAY_PREAMBLE` (`src/replay.ts:13`) contains `Tool names in the replay are the names you call: DSH tools are only available as mcp__dsh__<name>.`
- Fingerprints hash the unprefixed names.

### Doctor
Doctor expects the `dsh` server status `connected` and `mcp__dsh__`-prefixed tools (`src/doctor-runtime.ts:312-364`).

### Guards
- `tests/tool-server.spec.ts` › `raw-schema DSH MCP tool server` (6 tests):
  - › `validates catalog identity and DSH-only Claude tool names`
  - › `preserves DSH tool errors and rejects missing IDs or unknown names`
  - › `replaces a settled catalog and fails closed on mutation while a call is pending`
- `tests/pending-tools.spec.ts` › `pending DSH tool correlation` › `waits for handler registration and fails closed when registration never arrives`
- `tests/pending-tools.spec.ts` › `pending DSH tool correlation` › `accepts a handler that registers 8 seconds late under host load`
- `tests/tool-bridge.spec.ts` › `DSH-owned MCP pause and resume` (7 tests)

---

## 9. Model catalog and context window (`src/models.ts`, `src/model-presentation.ts`)

- **Provider.** `PROVIDER_ID = 'claude-sdk-local'`, `PROVIDER_NAME = 'Claude Subscription'`.
- **Aliases and efforts.**
  - `BUILTIN_MODEL_ALIASES = ['default', 'sonnet', 'opus', 'haiku']`
  - `CLAUDE_REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']`
  - `resolveClaudeEffort` raises `CLAUDE_INVALID_MODEL` with `Claude reasoning effort must be a string` or `Claude reasoning effort must be one of low, medium, high, xhigh, max`.
- **Alias resolution.** `resolveClaudeModel(m, default)` maps only `'default'`, to the configured default or the `preferences/default-model` value. Any other id passes through after `validateModelId`.
- **Baseline window.** `modelContextWindow(id)` (:18-23) is `200000` when the id matches `^(opus|sonnet|haiku)(?:\[1m\])?$` or `^claude-(opus|sonnet|haiku|3(?:-[57])?)-(?:\d|opus|sonnet|haiku)`. Otherwise it is `undefined`, and the `context` key is omitted.
- **Static catalog** (no account source).
  - `modelCatalog(default)`: the deduped ids `[resolvedDefault, 'sonnet', 'opus', 'haiku']`, each `{provider, id, ...presentation, inputModalities:['text','image']}`, frozen.
  - `resolvedModelInfo(provider, id, default)`:
    - Raises `CLAUDE_INVALID_PROVIDER` ``expected provider "claude-sdk-local", received "<p>"`` for any other provider.
    - Keeps the requested `id`. Describes the resolved model.
    - `reasoning.efforts` items are `{id, name:'Low'|'Medium'|'High'|'Xhigh'|'Max', description:'<id> Claude adaptive-thinking effort'}`.
    - Adds `context.contextWindow` from the baseline.
- **Account catalog** (the production path).
  - `accountModelCatalog(accounts)` lists the union of `models` keys from accounts that are not `DISABLED` or `SUSPENDED`, excluding `default`, ordered by most recent `verifiedAt` (`listedAccountModels`). An empty pool gives `[]`.
  - `listedModelId(accounts, m)` returns `m` if some account lists it. Otherwise it returns the first row id whose `modelMetadata[id].resolvedModel === m`. Otherwise it returns `m` (:145-154).
  - `accountModelInfo` (:167-211):
    - The matching accounts are those not `DISABLED` or `SUSPENDED` that list the mapped id. With none, it raises `CLAUDE_INVALID_MODEL` `Model has not been verified for an active account`.
    - Efforts are the union of the accounts' efforts, filtered to the known vocabulary. Each item is `{id, name: <lowercase id>}`. **`reasoning` is omitted when no efforts are known**, because DSH rejects an empty effort list.
    - Presentation comes from the most recently verified matching account that has a `displayName`.
    - **Context window (#79).** `min` over the *observed* `modelMetadata[id].contextWindow` values (safe positive integers) of matching accounts. Only when none is observed does the family baseline apply.
- **Display names** (`modelPresentation`), checked in order:
  1. The official `displayName`, prefixed `Claude ` if it lacks it.
  2. `claude-<family>-<ver>[-YYYYMMDD]` becomes `Claude <Family> <v.v>` (with the date when present).
  3. A bare family becomes `Claude <Family>`, with description `Claude selects the version for this alias. Refresh the connection in Claude Subscription settings to show its current version.`

  The families are opus, sonnet, haiku and fable.
- **Row ids** (`src/profile-verifier.ts:7-8`).
  - `CLAUDE_ADAPTER_ROW_ID = 'llm-claude-sdk-local'`. The verifier requires that row to equal `{id, name:'@asuha/dsh-claude-model-provider'}`.
  - `DEFAULT_MODEL_ROW_ID = 'agent-default-model'`. The verifier requires it to select `claude-sdk-local/default`.
- Guards:
  - `tests/models.spec.ts` › `Claude model aliases` (5 tests)
  - `tests/model-alias.spec.ts` › `a real Claude model id that the CLI lists only under an alias` (4 tests)
  - `tests/model-presentation.spec.ts` (3 tests)
  - `tests/account-management.spec.ts` › `advertises only verified active capabilities and labels missing quota as unknown`
  - `tests/interruption-regression.spec.ts` › `interruption regressions` › `advertises the smallest observed account capacity, ignoring accounts not yet observed`
  - `tests/profile-verifier.spec.ts`

---

## 10. Storage

**The rewrite keeps the schema at version 2, unchanged, so no migration is required.** Any future schema change requires a new version number, an open-time migration from 1 and 2, and a test in `tests/state-scale.spec.ts`.

### 10.1 Artifacts

| artifact | path | mode / rule | cite |
|---|---|---|---|
| state dir | `config.stateDirectory \|\| $DSH_HOME/claude-sdk-local` (CLI: §6.1) | a writer runs `mkdirSync(recursive, 0o700)` and then **always** `chmodSync(0o700)` | `src/storage/store.ts:73-75` |
| DB | `<dir>/state.sqlite` (+ implicit `-wal`/`-shm`) | `chmod 0o600` after every successful writer open; `-wal`/`-shm` are not chmodded | :105,128 |
| writer lock | `<dir>/writer.lock` = `{"pid":<int>,"owner":"<uuid>"}` | `openSync('wx', 0o600)` | :76-81 |
| credentials | `~/.claude/.credentials.json` (default profile) or `<profileRef>/.credentials.json` | written after a verified login only. Dir `0o700`. Atomic: write `.<name>.<pid>.tmp` with mode 0600, chmod, rename; the temp file is removed on failure. Failure raises `LOGIN_NOT_COMMITTED`; a Keychain failure rolls back | `src/login-install.ts:12-68` |
| macOS Keychain | service `Claude Code-credentials` or `Claude Code-credentials-<sha256(NFC dir)[0:8]>`; account `$USER`/`$LOGNAME`/`userInfo()` | copied via `security -i` on stdin (hex `-X`), never on argv; the staging entry is deleted; on darwin this is the commit point | :14-18,80-132 |
| login staging | `mkdtemp($TMPDIR/dsh-claude-login-XXXX)` | `rm -rf`, together with its Keychain item, on a terminal phase, dispose or begin failure | `src/ui/controller.ts:244,277,447-453` |
| per-session limit file | `sessionMaxGenerationsFile` | read only, on each new query: `{"<sessionId>": {"maxGenerations": <int ≥1>}}` | `src/session-generations.ts:18-54` |
| sibling pool | basename `claude-sdk-web` ↔ `<parent>/claude-sdk-local`; any other basename, or `:memory:`, has none | after a verified login, the sibling's `accounts` rows with the same `profileRef` are set `READY` (`'mirrored'`/`'absent'`/`'locked'`) | `src/login-install.ts:134-176` |

The ledger, metrics and failure evidence are not files. They are collections in `state.sqlite`. Nothing else in `src/` writes files.

### 10.2 Schema, verbatim
Driver: `node:sqlite` `DatabaseSync`. There is **no `PRAGMA user_version`**. The version is the row `meta/schema`, with `STATE_SCHEMA_VERSION = 2` (`src/storage/store.ts:15`).

Writer open (:107-109):
```sql
PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS state (collection TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, k1 TEXT, k2 TEXT, k3 TEXT, PRIMARY KEY(collection,key));
```
Schema-1 legacy table (`tests/state-scale.spec.ts:57-59`):
```sql
CREATE TABLE state (collection TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(collection, key))
```
Column upgrade, run only when `PRAGMA table_info(state)` lacks `k1` (:203-208):
```sql
ALTER TABLE state ADD COLUMN k1 TEXT
ALTER TABLE state ADD COLUMN k2 TEXT
ALTER TABLE state ADD COLUMN k3 TEXT
```
Re-index, then indexes, on every writer open (:209-246):
```sql
UPDATE state SET
         k1 = json_extract(value, '$.session'),
         k2 = json_extract(value, '$.callId'),
         k3 = json_extract(value, '$.state')
       WHERE collection = 'ledger' AND (
         k1 IS NOT json_extract(value, '$.session') OR
         k2 IS NOT json_extract(value, '$.callId') OR
         k3 IS NOT json_extract(value, '$.state')
       )
UPDATE state SET k1 = json_extract(value, '$.identity'), k2 = NULL, k3 = NULL
       WHERE collection = 'bindings' AND k1 IS NOT json_extract(value, '$.identity')
UPDATE state SET
         k1 = printf('%016d', json_extract(value, '$.finishedAt')),
         k2 = NULL,
         k3 = NULL
       WHERE collection = 'usage' AND (
         k1 IS NOT printf('%016d', json_extract(value, '$.finishedAt')) OR
         k2 IS NOT NULL
       )
CREATE INDEX IF NOT EXISTS state_ledger_call ON state(k1, k2) WHERE collection = 'ledger'
CREATE INDEX IF NOT EXISTS state_ledger_open ON state(k1) WHERE collection = 'ledger' AND IFNULL(k3, '') NOT IN ('COMMITTED', 'FAILED')
CREATE INDEX IF NOT EXISTS state_ledger_settled ON state(k3)
       WHERE collection = 'ledger' AND k3 IN ('COMMITTED', 'FAILED')
CREATE INDEX IF NOT EXISTS state_binding_identity ON state(k1, key) WHERE collection = 'bindings'
```
Index keys written by JS on every `set` (:20-43, 148-157). A property that is not a string is stored as NULL.

| collection | k1 | k2 | k3 |
|---|---|---|---|
| `ledger` | `session` | `callId` | `state` |
| `bindings` | `identity` | NULL | NULL |
| `usage` | `finishedAt`, zero-padded to 16 digits (non-negative safe integer only, else NULL) | NULL | NULL |
| other | NULL | NULL | NULL |

Values are `JSON.stringify` on write and `JSON.parse` on read.

Queries callers depend on:
- `list` is `ORDER BY key`.
- ledger lookups use `INDEXED BY state_ledger_open` / `state_ledger_call` (`src/sessions/ledger.ts:43-62`).
- bindings last-route lookup: `INDEXED BY state_binding_identity … ORDER BY key DESC LIMIT 1`. It falls back to a list filtered by identity, taking `.at(-1)`, when the store is not indexed or any binding has `k1 IS NULL` (`src/ui/controller.ts:43-55`).
- usage eviction: `ORDER BY k1, key LIMIT ?` (`src/metrics/history.ts:64-69`).
- `pruneSettledLedger(1024)` deletes the oldest rowids among settled rows (:177-196).
- `hash(v) = HMAC-SHA256(meta/salt, v)` as hex (:262-264).

### 10.3 Versioning and open-time maintenance (writer, :73-135)
1. Unless the path is `:memory:`: mkdir/chmod 0700, then acquire `writer.lock` (§10.4).
2. Open the DB, then run the pragmas and `CREATE TABLE IF NOT EXISTS`.
3. Read `meta/schema`. A value that is defined and is neither `1` nor `2` throws `UNSUPPORTED_STATE_SCHEMA`. The DB is closed, the lock unlinked, and **no rows are touched**.
4. In one `BEGIN IMMEDIATE` transaction:
   - ALTER the k-columns if they are missing.
   - Set `meta/schema = 2`.
   - **If `meta/salt` is missing, set it to `randomBytes(32).hex`. An existing salt is never overwritten.**
   - Delete `meta/auth-mutation`.
   - Strip `probe` from `meta/provider-circuit`.
   - `DELETE FROM state WHERE collection='reservations'`.
   - Re-index, create the indexes, and prune the settled ledger to 1024.
5. `indexed = true`, chmod the DB to 0600, and add the store to `openWriters`.

| from | to | change |
|---|---|---|
| no file | 2 | table with k-columns, schema 2, new salt, indexes |
| 1 (no k-columns) | 2 | ALTER ×3, backfill, indexes, prune settled rows to 1024, schema 2 |
| 2 without k-columns | 2 | a writer completes the columns; a reader refuses the file |
| any other | — | `UNSUPPORTED_STATE_SCHEMA`, nothing deleted |

**Read-only open** (:60-71):
- No lock, no pragmas, no writes. `set` throws.
- It accepts schema 1 (`indexed=false`, falling back to a list plus a JS filter) and schema 2 with the k-columns.
- Anything else raises `UNSUPPORTED_STATE_SCHEMA`. That includes a missing `meta/schema` row.
- Reads work beside a live writer, through WAL.

**`meta/salt` must be preserved.** It feeds every account identity (`hash('subscription-org:' + orgId)`, `src/auth/official.ts:221`), every session key and every diagnostics id. Regenerating it orphans all accounts and bindings.

### 10.4 Locking (#59)
- **Acquire.**
  - `openSync(lock, 'wx', 0o600)` and write `{pid: process.pid, owner: randomUUID()}`.
  - On `EEXIST`: call `recoverStateLock(dir)` once, then retry `acquire()` once.
  - Any failure in recovery or in the retry, and any create error other than `EEXIST`, throws `Error('STATE_IN_USE: close the other writer; doctor recovery requires a confirmed dead PID', {cause})`. The `cause` is the original `EEXIST` error or the retry error (:82-101).
- **`recoverStateLock(dir)`** (:303-315), step by step:
  1. Read the lock.
     - `ENOENT` returns `{status:'NO_STALE_LOCK'}`.
     - Unparseable JSON raises `RECOVERY_LOCK_UNREADABLE`.
     - A `pid` that is not a positive integer, or an `owner` that is not a string, raises `RECOVERY_LOCK_INVALID`.
  2. Check liveness with `process.kill(pid, 0)`. **Only `ESRCH` counts as dead.** A live PID or `EPERM` throws `Error('STATE_IN_USE')`.
  3. Re-read the lock. If it is gone, return `NO_STALE_LOCK`. If `owner` changed, raise `RECOVERY_OWNER_CHANGED`.
  4. `rm -f` the lock and return `{status:'STALE_LOCK_RECOVERED'}`.
- **Release.**
  - `close()` is idempotent. It removes the lock only when `readLock().owner === this.owner`, and tolerates a lock that is already gone.
  - One `process.on('exit')` listener closes every open writer. There are no signal handlers.
- **Concurrency.**
  - `:memory:` and read-only opens take no lock. The SQLite busy timeout is 5000 ms.
  - Transactions are `BEGIN IMMEDIATE`/`COMMIT`/`ROLLBACK`, not reentrant.
  - In-process serialization uses `KeyedQueue` (per session, auth, `account-management`). The login gate is an in-memory `WeakMap` and is never persisted.

### 10.5 Persisted value shapes (enum strings stored verbatim)

| key | shape |
|---|---|
| `accounts/<identity>` | `{identity, aliases: string[], profileRef: 'default'\|abs, state, verifiedAt, extraUsageOffConfirmedAt?, authRecheckedAt?, modelsRefreshedAt?, models: Record<id, effort[]>, modelMetadata?: Record<id, {displayName?, description?, resolvedModel?, contextWindow?, maxOutputTokens?}>, windows: QuotaWindow[], isDefault?, parallelLimit /*4*/}` |
| QuotaWindow | `{key, scope: '*'\|<model>\|'opus'\|'sonnet', epoch: String(resetMs ?? 'unknown'), observedAt, resetsAt?, utilization?, remainingWork?, hardBlockedUntil?, probedAt?, source: 'sdk'\|'fixture'\|'estimate'}` |
| `bindings/<hash([cwd, sessionId ?? uuid, purpose ?? 'conversation'])>` | `{key, identity, model, effort?, generation, sdkSessionId?, historyRevision?, prefixDigest?, systemDigest?, toolDigest?, attachmentDigest?, runtimeVersion?, committedCursor, pendingTools: string[], reason}` |
| `reservations/<requestId>` | `{requestId, identity, session, epochs, predictedWork: 1, createdAt}`; wiped on every writer open |
| `ledger/<JSON [session,turn,callId]>` | `{key, session, turn, callId, argsDigest, state}`, with `state ∈ PROPOSED\|AUTHORIZED\|RUNNING\|COMMITTED\|FAILED\|OUTCOME_UNKNOWN` (only `PROPOSED`/`COMMITTED`/`FAILED` are written) |
| `usage/<requestId>:<attempt>` | `{id, session, identity, model, effort?, startedAt, finishedAt, firstOutputAt?, outcome: 'response'\|'tool-boundary'\|'error'\|'aborted', attempts, usage, quotaEpochs, sdkRetries, failure?}`; keeps 512 rows; written once per id |
| `metrics/<identity>` | `{responses, toolBoundaries, failed, usage}`; cumulative; a negative or unsafe counter raises `INVALID_USAGE_COUNTER` |
| FailureEvidence | `{code, phase, chain: [{name, code?, frames ≤5 × ≤120ch}] ≤3, cleanup?, sdk: {events, last?, lastAt?, silentMs?}, process?, detail? (≤8)}`; no messages are stored |
| `meta/provider-circuit` | `{failures, lastFailure, until, probe?}`: 3 failures within 60 s open the circuit for 30 s, then one half-open probe |
| `meta/schema` / `meta/salt` | `2` / a 64-hex string |
| `preferences/default-model` | a model-id string |
| `shadow/<sessionKey>` | `{mode:'shadow', baseline, predicted?, reason, elapsedMs}` |

- Binding `reason` values: `work-conserving-sticky`, `explicit-model-or-effort-change`, `confirmed-quota-migration`, `bound-account-replaced`, `bound-account-lost-capability`, `profile-relogin`, `cancelled`.
- Account `register` merges: the incoming fields win, `aliases` are unioned, and the old `windows` are kept (`src/routing/router.ts:146-159`).
- `remove` drops the alias. When no aliases remain, it sets `state: 'DISABLED'` and deletes `isDefault`. **The row is never deleted.**

### 10.6 Compatibility tests

| behavior | guard |
|---|---|
| schema-1 writer migration keeps open ledger rows and refuses re-propose of retained settled ids | `tests/state-scale.spec.ts` › `legacy state files` › `keeps crash recovery and refuses retained settled call ids after a writer opens an old database` |
| a schema-1 read-only open changes nothing | › `legacy state files` › `reads an old database without rewriting it` |
| an unindexed row after migration falls back to the greatest key | › `legacy state files` › `uses the greatest binding key when a migrated file still has an unindexed row` |
| an old 3-column insert cannot corrupt a migrated file | › `legacy state files` › `reads a migrated file and leaves it unchanged when the previous insert runs` |
| schema 2 without k-columns | › `legacy state files` › `finishes index columns for schema 2 and does not read that file without them` |
| schema ∉ {1,2} | › `legacy state files` › `rejects a schema other than 1 or 2 without deleting rows` |
| settled cap and usage eviction | › `settled ledger and usage retention` (3 tests) |
| indexed lookup cost | › `ledger request cost` › `looks up one request without parsing or scanning the rest of a large ledger` |
| reservations wiped; second writer refused | `tests/routing.spec.ts` › `subscription routing acceptance` › `A-010 A-040 persists sticky identity and rejects two writers` |
| reader beside a writer; recovery statuses | `tests/account-management.spec.ts` › `supports safe read-only diagnostics during a live writer and explicit dead-lock recovery` |
| credential install, Keychain, sibling mirror | `tests/login-install.spec.ts` (all describes); `tests/login-commit.spec.ts` (2 tests) |

Unguarded storage rules:
- dir and DB chmod
- salt creation and preservation across reopen
- stripping `meta/auth-mutation` and `provider-circuit.probe`
- `shadow` never pruned

---

## 11. Regression register (PRs #57–#79)

| PR | rule | guard(s) |
|---|---|---|
| #57 | A response that ended with no stop reason is abandoned at the next `message_start`. Its open text/reasoning blocks get `block-end`, it stays in the DSH stream, and it leaves reconciliation. If it had already streamed a tool call, the turn fails closed with `CLAUDE_PROTOCOL_ERROR` `Claude Code resent a response after streaming part of a tool call that DSH cannot withdraw`. Block indices count across the SDK turn, so a duplicate `block-start` index is ignored. A response with a stop reason is never abandoned. | `tests/output.spec.ts` › `Claude Code resending a response it cut off mid-stream` › `reconciles the resent tool call against the completed message` / `still rejects a resent tool call whose completed input differs` / `finishes a resent text answer and keeps the cut-off prefix DSH already streamed` / `fails closed when the cut-off response had already streamed a tool call to DSH` |
| #58 | A `fallback` block, streamed or completed, always ends as `CLAUDE_MODEL_REFUSAL`, also when `trigger` is absent, `null` or not an object. The category is shown only for `trigger.type==='refusal'` with a string `category`. | `tests/output.spec.ts` › `Claude model refusal` › `a fallback block %s` › `ends the turn as an uncategorized refusal when %s` |
| #59 | `writer.lock` (`wx`, 0600, `{pid, owner}`). On `EEXIST`: recover once, retry the create once. Reclaim only when the PID is `ESRCH`-dead and the owner is unchanged on re-read. A live/`EPERM` PID, an unreadable/invalid lock, a changed owner or a lost race all throw `STATE_IN_USE: close the other writer; doctor recovery requires a confirmed dead PID`, and the lock stays. One exit listener closes every writer. `close()` is idempotent and tolerates a missing lock. A signal-killed process leaves the lock for the next writer to reclaim. `doctor --recover`: `NO_STALE_LOCK`/`STALE_LOCK_RECOVERED`, exit 0. A live writer gives `{status:'BLOCKED', code:'STATE_IN_USE'}`, exit 2. A truncated lock gives `RECOVERY_LOCK_UNREADABLE` (CLI: `FAILED`/`COMMAND_FAILED`, exit 1). | `tests/state-lock.spec.ts` › `writer.lock acquisition` › `reclaims a lock whose pid is dead` / `refuses a lock whose pid is live or inaccessible` / `refuses a dead-pid lock whose owner changes before the unlink` / `closes once and tolerates a lock that is already gone`; › `writer.lock on clean process exit` › `` releases the lock after ${name} `` (`an empty event loop`, `process.exit(0)`); › `doctor --recover` › `runs the real recovery and treats an absent lock as recovered` / `blocks on a live writer and keeps its lock`; `tests/account-management.spec.ts` › `supports safe read-only diagnostics during a live writer and explicit dead-lock recovery`; `tests/routing.spec.ts` › `subscription routing acceptance` › `A-010 A-040 persists sticky identity and rejects two writers` (`cause.code === 'EEXIST'`) |
| #60 | `MCP_HANDLER_REGISTRATION_TIMEOUT_MS = 30_000` (was 5_000), with no retry. Past 30 s: `CLAUDE_TOOL_PROTOCOL_ERROR` `Claude MCP handlers did not register before the tool boundary`. Abort or a recorded failure ends the wait at once. | `tests/pending-tools.spec.ts` › `pending DSH tool correlation` › `accepts a handler that registers 8 seconds late under host load` / `waits for handler registration and fails closed when registration never arrives` |
| #61 | No runtime behavior (dsh rc.3 accepted). | `tests/doctor.spec.ts` › `dsh-claude-plugin doctor` › `validates peer range accepts 0.2.x prereleases under default npm semver` |
| #62 | `AUTH_RECHECK_INTERVAL_MS = 60_000`. `#recheckLogin` runs `claude auth status` plus the identity check, under the per-account lock, at most once per 60 s per account. `authRecheckedAt` is persisted **before** the check, so processes that share the state share the limit. There is no recheck when `extraUsageOffConfirmedAt` is unset or the profile login is held. (a) An `auth` turn failure pins `AUTH_REQUIRED` only if the recheck fails; on a pass the account stays `READY` and the turn still ends `CLAUDE_AUTHENTICATION_FAILED`. (b) Where routing would fail `BOUND_ACCOUNT_UNAVAILABLE` (bound account `AUTH_REQUIRED`) or `POOL_UNAVAILABLE` (`AUTH_REQUIRED` accounts serve the model), those accounts are rechecked. On a pass, a transaction sets `READY` only if the account is still `AUTH_REQUIRED`, and the same turn continues. On a fail, the turn gets the same code. Suspended and billing pins are unchanged. The rules apply to both pools. (`src/sessions/provider.ts:55,252,267-288,301-323,648-660`) | `tests/auth-recheck.spec.ts` › `AUTH_REQUIRED recovery (%s)` (`claude-sdk-web`, `claude-sdk-local`) › `keeps the account ready after a transient authentication failure` / `restores a bound AUTH_REQUIRED account when the login check passes and runs the turn` / `restores an AUTH_REQUIRED account for a new session and runs the turn` / `keeps a really expired login pinned and rechecks it at most once per interval` / `never rechecks an account pinned for extra usage` |
| #63, #64 | No runtime behavior (pstack sync). | — |
| #65 | Test-only. The ledger cost test requires 100k-row lookup < 10× the 1k-row lookup (fastest of 7 interleaved samples) and < 40 `JSON.parse` calls. The forecast test uses a frozen clock. | `tests/state-scale.spec.ts` › `ledger request cost` › `looks up one request without parsing or scanning the rest of a large ledger`; `tests/forecast.spec.ts` › `keeps shadow predictions inactive and falls back for unknown capacity, data or calculation budget` |
| #66 | No runtime behavior. | — |
| #67 | `MODEL_LIST_TTL_MS = 6h`, `MODEL_LIST_RETRY_MS = 15min` (`src/model-refresh.ts:6-7`). A failed read keeps the last good list. In `#route`, a `POOL_UNAVAILABLE` triggers one `refreshIfStale()` per request (`listsReread`), then a second route. This happens only when some account lacks the model **and** its list is stale (`isStale`: TTL, back-off, login hold). A busy pool that serves the model does not re-read. If the model is still missing, the turn fails `POOL_UNAVAILABLE`. No picker is called. (`src/sessions/provider.ts:344-357`) | `tests/stale-model-route.spec.ts` › `a turn that only a stale model list blocks` › `rereads the stale list and runs on the account that gained the model, without any picker call` / `still reports the pool unavailable when the fresh list lacks the model too`; `tests/model-refresh.spec.ts` › `background model list refresh` (5 tests) |
| #68, #70 | No runtime behavior (dsh rc.4, rc.5 accepted). | `tests/doctor.spec.ts` › `dsh-claude-plugin doctor` › `validates peer range accepts 0.2.x prereleases under default npm semver` |
| #69, #71 | No runtime behavior (lockfile vite bump; release next.11). | — |
| #72 | `ResponseSpan` records the `message_start` id and `streamed`. An `assistant` message with no prior stream events, or with an id that differs from the streamed one, opens a non-streamed response. An unfinished streamed response is abandoned first (#57). Each completed block goes to DSH as `block-start`, one delta, `block-end`, and joins `outputBlocks`. Its usage counts as one API call, and the usage of a cut-off `message_start` stays counted. A `message_start` without an id keeps the streamed path. | `tests/output.spec.ts` › `Claude Code falling back to a non-streaming request` › `adopts the completed response when the stream ended before message_start` / `adopts the completed response when the stream ended after an empty message_start` / `finishes a non-streamed text answer at the result` |
| #73 | `LOGIN_REQUIRED` state, set by a failed verify on the same profile or by a turn whose login check throws `SUBSCRIPTION_LOGIN_REQUIRED` (`StickyRouter.loginRequired`). Only a verified login clears it; the 60 s recheck does not. `route()` on such a pin throws `SUBSCRIPTION_LOGIN_REQUIRED` with the preferred alias. `migrate(…,'unavailable')` replaces it as it does a `DISABLED` pin. The turn releases its reservation, migrates and continues; with no other account it fails with the visible alias. A held profile login keeps the session on its account. | `tests/account-management.spec.ts` › `marks an account logged out when verify finds no official login, until a later verify succeeds`; `tests/routing.spec.ts` › `subscription routing acceptance` › `names a logged-out pin and replaces it with another usable account`; `tests/subscription-provider.spec.ts` › `subscription provider request boundary` › `a pinned account whose official login is gone` › `completes the turn on another ready account and stops routing to it` / `fails with the account alias when no other account can continue` / `keeps the session on its account while that profile login is held %s` |
| #74 | `sessionMaxGenerationsFile` (`''` = off; absolute only) and `maxSessionGenerations` (1..1000, default `maxGenerations`). Each new SDK query re-reads the file. A listed `sessionId` gets `maxTurns = min(entry.maxGenerations, maxSessionGenerations)`. Every file problem (`unreadable`, `invalid-json`, `not-listed`, `invalid-entry`, `no-session-id`) falls back to `maxGenerations` and never fails the request. A `session-generations.fallback` diagnostic (no session id) is emitted, except for `disabled`. A live query keeps its limit. | `tests/session-generations.spec.ts` › `per-session maxGenerations override` › `keeps maxGenerations when the option is off, even for a listed session` / `applies the listed per-session limit` / `clamps the per-session limit to maxSessionGenerations` / `does not raise anything when maxSessionGenerations is left at its default` / `leaves unlisted and anonymous sessions on maxGenerations` / `reads the file per new query so entries apply without a restart` / `falls back to maxGenerations on %s` / `rejects a relative sessionMaxGenerationsFile` |
| #75 | `HARD_BLOCK_PROBE_INTERVAL_MS = 5 * 60_000`. A hard-blocked account is a probe candidate only when no eligible unblocked account exists (`probeAllowed`), in both `choose` and bound `route`. A bound session then gets `BOUND_ACCOUNT_COOLDOWN` and migrates. A stored hard block confirms a quota migration. A quota migration to a busy free account waits for it. Single-account pools are unchanged. | `tests/stale-hard-block.spec.ts` › `a stored hard block yields to fresh evidence` › `gives a new session to a busy unblocked account, not to a probe of a blocked one` / `moves a session bound to a blocked account to a free one instead of spending its turn on a probe` / `waits for a busy free account instead of failing a session bound to a blocked one` |
| #76 | Degraded replay names tool calls `mcp__dsh__<name>`. The preamble states `Tool names in the replay are the names you call: DSH tools are only available as mcp__dsh__<name>.` Fingerprints hash the **unprefixed** names (`claudeToolNames: false`), so stored states still match and exact resume works. A bare `tool_use` the SDK rejected is never executed, even when a DSH tool with that bare name exists; `No such tool available: X` is not auto-mapped. | `tests/replay.spec.ts` › `durable Claude replay planning` › `names replayed tool calls as the DSH MCP tools Claude can call` / `keeps exact resume for a settled tool exchange after the replay rename`; `tests/unavailable-tool-recovery.spec.ts` › `SDK rejection of unavailable tools` › `never executes a rejected bare name even when its DSH MCP tool is in the catalog` |
| #77, #78 | No runtime behavior (release next.12; pstack sync). | — |
| #79 | The advertised `context.contextWindow` = `Math.min` over observed `modelMetadata[id].contextWindow` (safe positive integers) of active accounts that list the model. The family baseline (200k) applies only when none is observed. Observed 1M plus unobserved gives 1M in either order; 1M plus observed 200k gives 200k. (`src/models.ts:194-197`) | `tests/interruption-regression.spec.ts` › `interruption regressions` › `advertises the smallest observed account capacity, ignoring accounts not yet observed` |

No test asserts the literal values of `MODEL_LIST_TTL_MS`, `MODEL_LIST_RETRY_MS` or `HARD_BLOCK_PROBE_INTERVAL_MS`. Keep them as stated.

---

## 12. Internal paths pinned outside `src/`

### 12.1 By `scripts/` and packaging (built `lib/` paths)

| consumer | path → names |
|---|---|
| `scripts/check-pack.mjs:24-35` | must pack `lib/cli.js`, `lib/doctor.js`, `lib/doctor-runtime.js`, `lib/index.js`, `lib/index.d.ts`, `lib/profile-verifier.js` |
| `package.json` `bin` / `exports` | `lib/provider-cli.js`, `lib/index.{js,d.ts}`, `lib/client.js`, `lib/client/index.d.ts` |
| `scripts/build-client.mjs` | entries `src/provider-cli.ts` → `lib/provider-cli.js`; `src/client/index.ts` → `lib/client.js` |
| `bench-forecast.mjs` / `bench-routing.mjs` | `lib/routing/forecast.js` → `shadowForecast`, `simulate`; `lib/routing/router.js` → `choose` |
| `benchmark.mjs` | `lib/benchmark.js` → `BENCHMARK_SCHEMA_VERSION`, `analyzeBenchmark`, `benchmarkTerminalSuccess`, `benchmarkTranscriptInvariant`, `digestBenchmarkText`, `renderBenchmarkMarkdown`, `validateBenchmarkObservation`; `lib/doctor.js` → `runDoctor`, `resolveDoctorExecutable`; `lib/tool-server.js` → `MCP_ALWAYS_LOAD_META`; `lib/process.js` → `sdkEnvironment`; `lib/index.js` → `*` |
| `live-acceptance`, `live-matrix`, `live-multi`, `live-hybrid`, `live-smoke`, `live-image-replay`, `live-interruption`, `live-repair-client` | `lib/index.js` → `resolveConfig`, `BridgeManager`, `defaultQueryFactory`, `ClaudeCodeAdapter`, `degradedReplayText`; `lib/auth/official.js` → `verifyAccount`, `assertAccount`, `officialStatus`, `profileEnvironment`; `lib/sessions/provider.js` → `SubscriptionProvider`; `lib/routing/router.js` → `StickyRouter`; `lib/metrics/history.js` → `UsageHistory`; `lib/storage/store.js` → `StateStore`; `lib/cli-state.js` → `resolveCliState` |
| `profile-install-e2e.mjs`, `verify-install.mjs` | `lib/profile-verifier.js` → `verifyProfileTransition`, `taggedValue` |
| `web-e2e.mjs` | `lib/web-e2e.js` → `DshRpcError`, `WEB_E2E_SCHEMA_VERSION`, `dshRpc`, `historyAssistantMarkerCount`, `historyHasAssistantMarker`, `historyHasToolResultMarker`, `inspectClaudeCatalog`, `parseDshReadyUrl`, `stableFailureCode`, `summarizeHistory` |
| `smoke-claude.mjs` | `lib/index.js` → `*` |

- `ops/*.mjs` and `bench/` import nothing from `lib/`.
- The scripts may be edited together with a rewrite. `check-pack.mjs`, `bin` and `exports` are part of this contract.

### 12.2 By tests (`src/` paths)
- **Pinned paths.** Tests import these modules directly, beyond `src/index.ts`:
  - `routing/types`, `storage/store`, `routing/router`, `sessions/provider`, `sessions/ledger`
  - `errors`, `auth/official`, `ui/controller`, `ui/rpc`, `ui/login-pty`
  - `login-view`, `login-exchange`, `login-install`, `login-command`
  - `failure-evidence`, `metrics/history`, `routing/control`, `routing/forecast`, `model-refresh`, `model-presentation`, `models`
  - `output`, `usage`, `input`, `replay`, `process`, `pending-tools`, `tool-server`, `tool-result`, `content`, `diagnostics`, `doctor`, `benchmark`
  - `cli`, `cli-state`, `provider-cli`, `storage/paths`, `async-queue`, `session-generations` (via index), `profile-verifier`, `web-e2e`
  - `client/index`, `client/login-panel`, `client/messages`
- **Most pinned.** `routing/types` (23 files), `index` (17), `storage/store` (12), `routing/router` (10), `sessions/provider` (9), `errors` (9), `auth/official` (8).
- **Test seams to keep, or to migrate together with their tests:**
  - `ProviderDependencies` (authenticate, createManager, now, readModelCatalog, maxAttempts, timeouts)
  - `observeSdk`, `AttemptObservation`
  - `AccountController` deps (verify, spawnLogin, commit)
  - `ClaudeQueryFactory`
  - `ModelListRefresher` ctor args
  - `StateStore(':memory:')` and `StateStore(dir, {readOnly})`
  - `CliDependencies` (`output`, `store`, `doctor`, `status`, `controller`, `recover`, `resolveState`, `loginIo`)
  - `prepareDshRequest`
- **Moving a module.** Moving a test import is allowed only when the test's assertions stay byte-identical. `tests/state-lock.spec.ts` › `writer.lock on clean process exit` transpiles `src/storage/store.ts` **by path**, so that file must stay a self-contained module.

---

## 13. Known quirks kept as current behavior (intentionally not changed)

1. **Verify drops the observed context window.**
   - `StickyRouter.register` spreads the incoming account (`src/routing/router.ts:146-159`). `verifyAccount` builds `modelMetadata` without `contextWindow` or `maxOutputTokens` (`src/auth/official.ts:223-231`).
   - So `add`/`verify` replaces the observed capacity until the next SDK result reports it again.
   - Contrast: the background list refresh preserves it (`src/model-refresh.ts:12-29`).
2. **`printf('%016d', NULL)` re-index.**
   - On every writer open, a `usage` row whose `finishedAt` is missing or not an integer gets `k1 = '0000000000000000'`, while JS `set` writes NULL (`src/storage/store.ts:225-234` vs :23-26). A `1.7` becomes `…0001`.
   - This changes eviction order only for such rows.
3. **`accounts list` on an empty machine.** A read-only open of a missing DB, or of a DB without `meta/schema`, throws. The CLI therefore prints `{status:'FAILED', code:'COMMAND_FAILED'}` and exits 1, not an empty list (`src/storage/store.ts:60-70`, `src/provider-cli.ts:140,205-216`). Untested.
4. **Dead `src/cli.ts` help.**
   - `runCli` is bound to no bin. Its HELP says install `may only add llm-claude-code`, but the real row is `llm-claude-sdk-local` (`src/cli.ts:38`).
   - Its stated defaults, model `sonnet` and timeout `20000`, are correct for `runDoctor` (`src/doctor.ts:29,236-238`). The bin passes `opus` and `30000` instead (§6.1).
   - `lib/cli.js` still ships (check-pack).
5. **`doctor --offline` is not parsed.** The help lists it (`src/provider-cli.ts:187`), but only `--live` is checked. Any `doctor` call without `--live` is offline.
6. **`flag()` in provider-cli does not check values.**
   - `--claude --x` takes `--x` as the command.
   - `--budget-generations` with no value uses the default `1`.
   - `--profile` with no value gives `''`, which becomes `default` with `--login` and is passed through as `''` without it (`src/provider-cli.ts:99-102,146,160`).
7. **Help text says `accounts list --json`.** `--json` is ignored, because output is always JSON.
8. **The runtime does not check that `stateDirectory` is absolute.** A relative value resolves against the process cwd (`src/index.ts:122`, `src/sessions/provider.ts:208-211`). The CLI profile lookup does require an absolute path.
9. **`shadow/<sessionKey>` rows are never read or pruned** (`src/sessions/provider.ts:501`).
10. **`-wal`/`-shm` files are not chmodded to 0600** (`src/storage/store.ts:128`).
11. **The effort `name` differs by path.** The static `resolvedModelInfo` uses capitalized names (`Low`, `Xhigh`). `accountModelInfo` uses the raw lowercase id with no description (`src/models.ts:51,208`).
12. **The RPC error `message` is the code itself** (`src/ui/rpc.ts:46`), and the UI shows it verbatim.
13. **`CLAUDE_AGENT_SDK_CLIENT_APP` and the McpServer version are hard-coded `0.1.0`**, independent of the package version (`src/process.ts:65`, `src/tool-server.ts`).
