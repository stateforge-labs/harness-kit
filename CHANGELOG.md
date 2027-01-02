# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and the project uses [Semantic Versioning](https://semver.org).

## Unreleased

### `@stateforge-labs/harness-hooks-server` (private)

- Added Antigravity installation, version negotiation, preview, refresh, rollback checks and safe removal of the managed entry in the global hooks file.

- Added fast hooks (G13): the login agent forwards hooks (socket op `hook` on its unix socket, a kept-alive gateway connection; every Claude Code and Codex hook is the compiled command, ADR 0008; a cold first hook may wait up to 1 s for the login), `harness-hooks` is compiled for `linux-x64`, `linux-arm64`, `darwin-arm64` and `darwin-x64` (darwin signed ad hoc) and served from the install bundle, and `GET /install/manifest(.txt)` picks the transport per harness and event from the capability matrix. A client on the binary path needs only `sh`, `curl`, `gzip` and a sha256 tool. Hook answers carry `Server-Timing`. The shim stays for other platforms and older harness versions. See `docs/plans/g13-fast-hook-client/`.

- Added `HOOK_ADMISSION`, the identity header settings, `HOOK_CLAIMS` and `HOOK_BUDGET_MS`.
- Added a policy layer (`HOOK_POLICY_URL`): an HTTP rules provider with a per-user cache and last-good fallback, and data-driven checks on `Agent`, `Bash` and `mcp__*` calls.
- Added an HTTP usage report: join of agent events, allow-listed records, bounded queue, retry.
- Added `install.ts claude --hook-set eng` with `--headers-helper` and `--env-headers`: a Claude Code block of five command hooks that run the TypeScript shim with the helper and the `ENG_PROJECT`/`ENG_AGENT_ROLE` headers.
- Added `HOOK_LOG_FILE=-` (log to stdout), a Dockerfile (`deploy/docker/Dockerfile`) and CI jobs that build the image on merge requests and publish semver tags on the default branch.
- Aligned the policy and usage contract with the policy service: gateway tool prefixes, skill-name guides, UUID uids, a `200` usage answer with a required `idempotency-key`, and fail-open on `404`, `403` and `422`.
- Added the install bundle (`HOOK_INSTALL_DIR`, `GET`/`HEAD /install/<path>`), `scripts/build-install.ts` and `install/install.sh` (install, `--check`, `--refresh`, `--rollback`). The bundle is **not signed**: the gateway's Authentik check covers every download, and the manifest's sha256 and size values catch a corrupt one. A lower `serial` is refused unless `--allow-downgrade`. There is no `manifest.json.sig`, no `allowed_signers`, no `not_after` and no signing job in CI (ADR 0006).
- Changed: the calls to the policy service forward the person's identity (`x-eng-uid`, `x-eng-user`, `x-eng-groups`, `x-eng-locale`) and name the service with `x-eng-internal-caller`; hooks-server has no login of its own and sends no `authorization` header and no `x-eng-internal-token`. `HOOK_POLICY_TOKEN` is removed: a set value stops the server at start (exit 2). `HOOK_ADMISSION=trusted-proxy` with `HOOK_TOKEN` also stops it. See ADR 0006.

## harness-adapters 0.13.0 - 2027-01-02

### `@stateforge-labs/harness-adapters`

- Added `client.descriptor.behaviors` and `client.planPrompt` to prepare a native goal, Swarm or Ultracode request for an existing interactive session. Unsupported combinations, controls and multiline objectives fail before submission.

## harness-adapters 0.12.0 - 2027-01-01

### `@stateforge-labs/harness-adapters`

- Added `runtime.listHarnesses()` and `runtime.harness(id)` to discover operations, plan and submit interactive and query commands, classify tool names and use existing engine and credential APIs through one bound client.
- Added `client.query` for bounded model, session and agent IDs. Keep titles, prompts, configuration and native instructions out of the returned pages.
- Shared the argument builder with `interactiveArgv` and documented CLI coverage, session selectors and result scopes across the four drivers.

## harness-hooks 0.7.0 - 2027-01-01

### `@stateforge-labs/harness-hooks`

- Recognize the additional Antigravity tool decision values and optional `PostToolUse.result`. Preserve the native failure response in the compiled and portable clients when offline policy is closed.
- Hardened Antigravity hooks file handling for conflicting entries, links and safe updates.

## harness-adapters 0.11.0 - 2027-01-01

### `@stateforge-labs/harness-adapters`

- Added `interactiveArgv(id, task?)` for supervised sessions using the installed Claude Code, Codex, OpenCode and Antigravity CLIs. The host owns the terminal, local profile and process lifetime.

## harness-adapters 0.10.0 - 2026-12-30

### `@stateforge-labs/harness-adapters`

- Added the Antigravity transcript reader under `./antigravity`: root/path discovery (`antigravityRoots`, `antigravityBrainRoots`, `locateAntigravityTranscript`, `listAntigravityTranscripts`), transcript enums and record parsing (`parseAntigravityRecord`, `readAntigravityRecords`, `antigravityHumanPrompt`, `antigravityToolUses`, `isAntigravityTruncated`), in-flight/background task tracking (`scanAntigravityInFlight`), context usage (`antigravityContextUse`), and documented Gemini family context windows (`antigravityContextWindow`, returning `null` for unverified model slugs).
- Added the read-only SQLite `conversation_summaries.db` reader exported solely from `./antigravity/store` (`antigravityStorePaths`, `openAntigravityStore`, `findConversationByCwd`, `getConversation`, `listConversations`), keeping `node:sqlite` out of `./antigravity`, `.`, and `./runtime` and querying only base columns shared by desktop and CLI schemas.
- Added a masked Antigravity transcript fixture and `provenance.json` under `packages/adapters/fixtures/antigravity/` (with structural task-prefix support in `tools/mask-captures.ts`).
- Needs `@stateforge-labs/harness-hooks` 0.6.1.

## harness-adapters 0.9.2 - 2026-12-29

### `@stateforge-labs/harness-adapters`

- Changed: `OPENCODE_DRIVER.run.agent` now attaches `openCodeSdkEngine()` by default so `createRuntime().agent("opencode", options)` uses OpenCode's agent engine without requiring `agentEngines` injection (passing `agentEngines: { opencode: openCodeSdkEngine({ installDir }) }` continues to override it).
- Needs `@stateforge-labs/harness-hooks` 0.6.1.

## harness-adapters 0.9.1 - 2026-12-29

### `@stateforge-labs/harness-adapters`

- Re-cut after raising real-subprocess hang ceilings in `installer-g13-negotiate.test.ts` (no runtime changes).
- Needs `@stateforge-labs/harness-hooks` 0.6.1.

## harness-hooks 0.6.1 - 2026-12-29

### `@stateforge-labs/harness-hooks`

- Re-cut after raising real-subprocess hang ceilings in `installer-g13-negotiate.test.ts` (no runtime changes).

## harness-adapters 0.9.0 - 2026-12-29

### `@stateforge-labs/harness-adapters`

- Added full Antigravity (`agy` v1.6.5) runtime and hook bridge support under `./antigravity`, registered in `builtinDrivers()` and `./declaration`.
- Needs `@stateforge-labs/harness-hooks` 0.6.0.

## harness-hooks 0.6.0 - 2026-12-29

### `@stateforge-labs/harness-hooks`

- Added the Antigravity (`agy` v1.6.5) hook adapter (`SessionStart`, `PreToolUse`, `PostToolUse`, `PreInvocation`, `PostInvocation`, `Stop`) with strict camelCase protojson I/O, optional `rootConversationId`, `call_mcp_tool` name constant, generated schemas, and symlink-refusing `hooks.json` installer/merger.

## harness-adapters 0.8.1 - 2026-12-28

### `@stateforge-labs/harness-adapters`

- Changed: Claude Agent SDK 0.3.358 and MCP SDK 1.32.3. The Claude SDK peer and the development pins move to the newest release of each.

## harness-adapters 0.8.0 - 2026-12-28

### `@stateforge-labs/harness-adapters`

- Added the event `text-delta` (`block`, `text`): the text of the main agent while the model writes it. The `text` event stays as it is, and the `text-delta` events of a block, joined, are its text. Secrets are cut, also one that is split over two events.
- Added the event `tool-end` (`id`, `outcome`: `done`, `failed` or `refused`): exactly one for each `tool` event of an agent run, also when the run is cancelled. A hook that denies after the tool ran does not make the outcome `refused`. The type `ToolOutcome` is exported.
- Added the capability cells `text-delta` and `tool-end`. The Claude and OpenCode agent engines give both; the OpenCode cells are `unmeasured` until the measuring script has run. The command line engines and the Codex agent say `not-implemented`.
- `agentContract` has two new checks, `text-delta-joins-to-text` and `tool-end-once-per-call`. A subject gives the scenarios `pieces` and `calls`, unless its harness says in its cells that it gives neither.
- **Breaking (types):** `RunEvent` and `AgentEvent` have two new kinds, so a `switch` that names every kind needs a branch for each or a default. At run time an event of a kind you do not know can be passed over. `Capabilities` has two new required members, which a driver of your own must fill.
- Changed: `idleTimeoutMs` of an agent run also restarts at each `text-delta`, so a long answer that is still being written no longer counts as idle.
- The OpenCode agent engine needs Node 24.15 or later, up to 26, for its child. The package itself still runs on Node 22.13 or later.
- Needs `@stateforge-labs/harness-hooks` 0.5.0.
- Added to the OpenCode agent engine: `effort`, for the Claude models it was measured with; the declaration names the words. A word a model does not have, or a word for any other model, is refused before any model call.
- Added to the OpenCode agent engine: `store`, `resume` and `checkpoint`, with `session` events. Only finished messages are stored, without secrets or folders of the run. A store only has to append and keep the order. `agentContract` has a new check, `session-store-append-only`, and every stored entry is checked before a session is taken up again.
- Added the `./declaration` entry: `harnessDeclarations()`, `declarationOf(word)` and `declarationDigest()`, what each harness with an agent engine can do, as plain data. Loading it loads no maker's package and no engine.
- Changed: `abilities.hooks` of a declaration holds only what the driver states in `agentFacts.brokenHooks`. `agentContract` has a new check `broken-hook` that breaks a layer and proves each stated point; a subject gives it `driver` and, per stated point, a run in `broken`.
- Changed (breaking for layers that match raw names): in an agent run the pipeline, `tool` and `refused` events name a tool of a given server without the server and say it in `server`. The finishing tool of a structured output is answered by the library and reaches neither the pipeline nor an event.
- Fixed: a server whose name holds a space, a dot or another such character was refused every call when built-in tools were off, because the permission list did not use the name the program gives it.
- Changed: a refused model call ends as `no-credit`, `limit-reached` (with `opensAt`) or `overloaded` instead of `exit`, and a reached spending budget as `budget-reached`. A `switch` over failure kinds needs these four.
- Added `AgentStart.limits.maxBudgetUsd` and the cell `max-budget` (`options.max_budget` in the declaration). `Capabilities` has a new required member.
- Fixed: two MCP servers whose tools would share a name (`a b` and `a.b`, or `a` and `a__b`), and two entries of one `allow` list that are one word, are refused with `invalid-config` before a run starts.
- Fixed (security): the command line engine wrote its deny list with raw names, so a denied tool of a server or tool name with a space, dot or other such character could be called when the user's own settings allowed the server. The lists now carry the names as Claude Code writes them.
- Changed (security): a text or pattern entry of `toolAllowlist` fits only a tool with `server: null`, so `"Read"` no longer lets a server tool of that name through; name it as `{ server, tool }`. A function form gets the server as second argument. Events decoded from a hook payload are not affected.
- Changed: the Claude SDK cells and hook points are measured again with SDK 0.3.345 and carry their evidence (`Support.evidence`, `evidenceOf`); `effort` is a measured SDK cell. `driverContract` has a new check, `sdk-evidence`: a driver that pins the version of its agent engine must have measured every usable SDK cell with it. A declaration gives an ability only for a measured cell, and lists the effort words that reach the model call.
- Added: a `compacted` event when the harness reports that it compacted the session.
- Added `AgentStart.harnessOptions`, read by the strict schema of the driver before anything starts. Claude takes `compact_at_tokens`.
- Added `HarnessDriver.word`, `also`, `harnessOptions` and `agentFacts`, and the driver contract check `harness-options`, which refuses a schema that could carry an address, a key, tools, hooks or settings.
- `runtime.agent()` takes any word or alias of a driver (`claude-agent-sdk` and `claude`). Two drivers that answer to one word make the runtime refuse every call as `invalid-config`; a copy of a built-in driver under a second key now does that.
- Added `fakeHarness()` to `./testing`: a whole fourth driver. `agentContract` now passes a harness without hooks when it refuses a run that asks for them.
- **Behaviour change:** a driver that says nothing about hooks now supports none, and a run with hooks is refused; before, a non-strict run accepted it.
- **Type change:** `Profile.id` and `PolicyNotice.harness` are now `string`.
- **Breaking:** the optional peer `@anthropic-ai/claude-agent-sdk` is now exactly 0.3.345 (was 0.3.316).
- The MCP servers of an agent run reach Claude Code over stdin (`mcpServersDelivery: "initialize"`). A `binary.path` older than 2.1.326 now fails at startup.
- A broken hook now refuses the tool. A `PreToolUse` or `PermissionRequest` with no sound answer is denied, or its callback throws under `onFailure: "block"`; a layer given no `onFault` of its own is no longer skipped there. A `refused` event with `source: "hook"` and `reason: "hook-broken"` says so.
- **Breaking:** added the run failure kind `hook-broken` (`point: "stop"`): a run whose last `Stop` hook check broke no longer ends ok. `SubagentStop` is not covered.
- A run that asks for hooks and gets none (no Claude hook adapter) ends `unsupported` instead of running without them.
- A `start.hooks.pipeline` from an older `harness-hooks` is refused with `invalid-config` on `hooks`.

## harness-hooks 0.5.0 - 2026-12-28

### `@stateforge-labs/harness-hooks`

- Fixed: a failed OpenCode tool call (`tool.execute.after` with status `error`) is a `post-tool-failure`, no longer a `post-tool`. Its `ctx.raw.error` is the text of the error, as with Claude Code. A status this version does not know is a `post-tool-failure` too and is reported under `wrong_type`. `result.output` is optional, as OpenCode sends it.
- Added `Decoded.payload`: what the layers read as `raw` when an adapter has to restate the payload.
- Changed: with `strict`, a deny of a gate event that has no reason of its own (`{ deny: true }`, `{ deny: {} }`) carries the reason of the strict deny.
- Changed: `ToolRef` also carries `input`, the arguments of the call, and `server`, the MCP server that owns the tool where the caller knows it (`null` from a decoded payload, which keeps the raw name).
- Changed: `NeutralEvent.harness` also takes the word of an engine written outside the library.
- Added the `trusted-proxy` admission mode (`AdmissionMode.TrustedProxy`): no token or `Host` check, the identity (uid, user, groups, locale) comes from configured headers, and a missing or malformed uid header is `401`.
- Added `ctx.identity` and `ctx.claims` to the middleware context. Claims are the allow-listed `x-hook-<name>` request headers (`claims` option of `createHookHandler`), with validated values.
- Added `budgetMs` to `createHookHandler` and `handle()`: when the pipeline runs past it, the answer is `{}` (or the deny of a fail-closed pipeline). Worktree events are exempt. `Handled` gains `budgetExhausted`.
- Added `NeutralReply.ask`: Claude Code `PreToolUse` answers `permissionDecision: "ask"`. Other harnesses ignore it. A deny wins over an ask.
- Added to the shim: `HOOK_HEADERS_HELPER` runs a command with the contract of Claude Code's MCP `headersHelper`, caches its headers on disk until the token's `exp`, and fails open. `HOOK_SHIM_ENV_HEADERS` sends set env vars as `x-hook-<claim>` headers.
- **Breaking:** the `Admit` function type now returns `{ refused: Response } | { refused: null; identity? }` instead of `Response | null`.
- Added `HandleOptions.strict`: a gate event (`pre-tool`, `permission-request`) with no sound answer gets the given deny, also when a layer given no `onFault` of its own fails. `Handled` gains `unanswered` (`UnansweredReason`), which also reports a `Stop` check that broke. Off by default.
- Added an optional second argument to `Pipeline.run` (`RunOptions`, with a `FaultResolver`).
- With `strict`, a layer of a gate or `stop` event that answers with something that is no reply object (a forgotten `return`) is a fault. Without `strict` it is still passed over.
- Added `Pipeline.resolvesFaults`. With `strict`, a pipeline without this mark (an older copy) is not run and counts as `pipeline-failed`.

## harness-adapters 0.7.0 - 2026-11-23

### `@stateforge-labs/harness-adapters`

- Added the `mcp-stdio` capability: an MCP endpoint can be a stdio child process. The Claude and Codex CLI engines accept it per run; OpenCode builds the per-run config but reports the capability as not implemented, and every SDK engine reports it as not implemented. URL endpoints stay refused on the CLI.
- Added: the Claude CLI passes `--allowedTools` for each stdio MCP endpoint, so a run can call only the tools it names, and `--disallowedTools` for listed tools outside the allow list. `mcp-allowlist` is supported on the Claude CLI.
- Added: Claude CLI runs report tool calls, refusals and failed tool servers from the stream.
- Added: Codex runs pass `--json` and report token usage, MCP tool calls and the session from the event stream. The final text still comes from the `-o` file.
- Changed: Codex runs with built-in tools off also disable shell, exec, image and web search, and a stdio MCP endpoint with an allow list offers only those tools.
- Changed: OpenCode allows each stdio MCP tool in an endpoint's allow list before the deny rules.

## harness-adapters 0.6.0 - 2026-11-16

### `@stateforge-labs/harness-adapters`

- Added the `./jsonl` subpath: `readLines`, `tailOf`, `tailLines`, `readJsonl` and `growTail` read whole lines of a JSONL file within a byte budget, and `parseRow`, `rowOf`, `rowsOf` and `textOf` read rows without throwing.
- Added the `./text` subpath: `unfenced` and `fitBytes`.
- Added the experimental `./telemetry` subpath: `serializeJobAttribute`, `mergeResourceAttributes` and `withJobAttribute` add one job attribute to `OTEL_RESOURCE_ATTRIBUTES` in an environment object without mutating it.
- Changed: OpenCode structured output is reported unsupported (not implemented), not unmeasured.

## harness-hooks 0.4.0 - 2026-11-16

### `@stateforge-labs/harness-hooks`

- `NeutralEvent.source` (`startup`, `resume`, `clear`, `compact` or `fork`) is set on a Claude Code or Codex `session-start` when the payload's `source` is one of those values.

## harness-adapters 0.5.0 - 2026-11-15

### `@stateforge-labs/harness-adapters`

- **Breaking:** `@anthropic-ai/claude-agent-sdk` is no longer a dependency. It is an optional peer dependency at exactly 0.3.316, so installing the package no longer installs the SDK or its native binary package (about 314 MB). A consumer that starts agent runs with the Claude engine adds it: `bun add --exact @anthropic-ai/claude-agent-sdk@0.3.316` or `npm install --save-exact @anthropic-ai/claude-agent-sdk@0.3.316`. Everyone else saves that install: one consumer that never starts an agent run goes from about 407 MB to about 40 MB of production install.
- A start that cannot load the SDK still ends `unavailable` with reason `spawn-failed`; its message now names the package and the exact version to add.
- `RunOutput` gains optional `tools` (the tool calls a run made) and `output` (a structured answer). A failed tool server is the new run failure kind `tool-server-failed`, with the server name. The `refused` run event source gains `permission`. No harness fills `tools` yet, so existing outputs are unchanged.
- `RunRequest.maxTurns` caps a Claude run's turns (`--max-turns`); a run that reaches the cap fails as `max-turns`, not as a generic exit. Codex and OpenCode runs with `maxTurns` fail as unsupported before spawning.
- `RunRequest.outputSchema` asks for JSON matching a schema; the answer arrives in `RunOutput.output`. Claude gets `--json-schema`; Codex gets the schema as `output-schema.json` in the run's scratch dir with `--output-schema`. OpenCode refuses it before spawning. A run that runs out of structured-output retries is an `unparsable` failure; a failed schema write is `scratch-failed`.
- `RuntimeFs` gains an optional `writeText(path, text)` that returns false on any error and never throws; `nodeFs` writes with mode 0600 and the fake records each write.
- A request's own `timeoutMs` beating the `headless()` one is now covered by a test.

## harness-hooks 0.3.1 - 2026-11-09

### `@stateforge-labs/harness-hooks`

- The Claude encoder carries context on PostToolUse and PostToolUseFailure.

## harness-adapters 0.4.0 - 2026-11-09

### `@stateforge-labs/harness-adapters`

- Usage output tokens are the cumulative count from the message stream, not the count at message start.
- Added the agent facet: `runtime.agent(id, options)` returns an `Agent` whose `start` yields a stream of `AgentEvent` values and a `settled` result that never rejects. Agent runs use the vendor SDK engine only; a cli agent run is refused as unsupported before anything starts.
- Added the Claude Agent SDK engine, with `@anthropic-ai/claude-agent-sdk` pinned at 0.3.316 as a dependency. It is loaded by a dynamic import at the first agent run, so importing the package or using the one-shot facet never loads it.
- The credential is one api key or token plus a mandatory base URL; the child environment is closed and built only from what the consumer passes. The consumer supplies the working, home, config and tmp directories, and the library creates none of them.
- Hooks: the consumer passes a `harness-hooks` pipeline, and the Claude engine calls it in process through SDK hook callbacks. A denied tool is also reported as a `refused` event. The session context is delivered at the first prompt, because the SDK does not fire SessionStart.
- An MCP endpoint `allow` list is enforced with built-in tools off; `runtime.agent(...)` refuses it, as `invalid-config` on `tools.builtins`, when built-in tools are on.
- An MCP endpoint with a bearer is passed as a header that names an environment variable, so the token never reaches the child's argument list.
- Cancel always resolves: it waits a bounded time for the stream, escalates to `SIGKILL` on the child process group, and the `finished` event carries `tree` (`gone` or `unconfirmed`) so a give-up is visible. Usage is raw per model message; the library computes no cost for agent runs.
- `./testing` additions: `agentContract` (its secret check provokes an echo through the subject's `echo` scenario), `fakeAgentEngine`, `fakeClaudeQuery` with `claudeMessages`, `fakeTranscriptStore` and a scripted Messages API.
- The Claude `base-url` and `mcp-none` sdk cells are supported, and the Claude sdk cells for the agent features are supported, each backed by a dated measurement recorded in `docs/agent.md`, which also lists what was not established. The Codex hook points under the SDK are unmeasured.
- Documentation: `docs/agent.md` (events, options, resume, store, hooks, cancel guarantees and the dated measured cells), `examples/agent/` with a runnable quick start the README repeats, an "Agent runs" section and an SDK cell table in the README, and the agent facet in the architecture page.
- `FakeAgentScript.tree` sets the process tree state a fake run reports. `FakeAgentScript.settleDelayMs` holds the end of a cancelled fake run open. The agent contract's cancel check no longer waits a tick, so a `cancel()` that resolves before the terminal event fails it.
- The transcript store is flushed eagerly.
- StructuredOutput is allowed when an output schema is set.
- `limits.mcpOutputTokens` is applied to the Claude child.
- The transcript store takes a structured key.
- Usage is flushed when a run ends early.
- A result produced before an abort is kept.
- harness-hooks is pinned exactly.

## harness-adapters 0.2.0 - 2026-11-09

### `@stateforge-labs/harness-adapters`

- Tool and env policy: `ToolPolicy` (`builtins`, `mcp`, `settings`, `strict`) with `TOOLS_OFF` and `TOOLS_DEFAULT`, and `EnvPolicy` (`inherit` with an optional transform, or `closed`).
- Per-harness capability cells (`CapabilityName`, `Support`, `isUsable`, `supportWhy`), declared by each built-in driver.
- Billed basis for cost reporting, with the cost capability declared per harness.
- `allowedModes` on `createRuntime` refuses credential modes that the consumer has not allowed.
- `baseUrl` on the Claude and Codex API-key credentials.
- A private working directory per run, removed on close unless kept.
- `./engine` subpath (experimental): the CLI engine contract for building a harness driver.
- `invalid-config` for a driver table that throws, instead of an uncaught exception.
- `./testing` additions: `fakeRuntime` with scripted runs, `calls`, `promptLimit` and `capabilities`; `fakeOutput`; and the driver contract checks.
- **Breaking:** a run with no `tools` option now resolves to `TOOLS_OFF` (no built-in tools, no MCP servers, no user settings). Pass `TOOLS_DEFAULT` to keep the harness defaults.
- **Breaking:** `Hermetic`, `Isolation`, `IsolationSpec`, the `hermetic`, `isolation` and `acceptVersions` options, `Plan.layers`, `Plan.isolation`, `RunOutput.hermetic` and `RunOutput.isolationDir`, `CredentialEvidence.observed` and `verified`, the `isolation-created` and `isolation-removed` library events, the private-home credential reasons and the `version-not-accepted` and `script-exhausted` reasons are removed. Use `tools`, `cwd: { private }` and `env` instead.
- **Breaking:** `opencodeHermeticEnv` is renamed `opencodeToollessEnv`.
- OpenCode: tools-off, settings-sources and ephemeral are now emulated with named leftovers, measured on OpenCode 2.2.6. MCP-none stays unmeasured.
- **Breaking:** the value of `OPENCODE_TOOLLESS_CONFIG` changes from `{"tools":{"*":false},"permission":{"*":"deny"}}` to a `{"permissions":[...]}` list of deny rules generated by the library. Anything that passes the constant to OpenCode now sends the new shape.
- `opencodeSessionListArgs()` and `opencodeSessionDeleteArgs()` now include `--standalone` in the arguments they return.

## harness-hooks 0.3.0 - 2026-11-09

### `@stateforge-labs/harness-hooks`

- Added the `./endpoint` subpath: `createHookHandler` builds a web-standard `(Request) => Promise<Response>` hook handler with token or loopback admission, and `serveNode` and `serveBun` serve it on a TCP port or a unix socket. A body over `maxBodyBytes` is answered `413`, and the endpoint reads no environment and writes no log. The subpath also exports `AdmissionMode`, `createAdmission` and `isLoopbackHost`.
- Added the stock layers `stopGuard`, `once` and `stripToolPrefix`. `Next` now accepts an optional replacement context, which `stripToolPrefix` uses.
- Added `HandleOptions` with an `onError` callback for `handle`, and an `onError` option on `createHookHandler`.
- Added `renderCurlShim`, which renders a POSIX sh hook shim that posts with curl (over TCP or a unix socket) instead of starting a JavaScript process, with `parseCurlVersion`, `curlSupports`, `pickCurlTokenSource`, `renderCurlTokenFile` and `CURL_MIN_VERSION`. It works with curl 7.55.0 or later and has two token mechanisms: curl 8.3.0 or later reads the token from `HOOK_TOKEN` through `--variable` and `--expand-header`; curl 7.55.0 up to 8.3.0 reads a header file (`tokenSource: "file"`); with no token (loopback or a user-only socket) `tokenSource: "none"` uses neither. The token never reaches curl as an argument. Added the `HOOK_SOCKET` variable name.
- Added: Claude `UserPromptSubmit` replies can now carry `additionalContext` when a layer returns context there; the built-in layers still answer `{}` on that event.
- Added `Handled.reply`: the neutral reply the pipeline produced, including `deny`, so an embedder can react without parsing the harness-specific body.
- Changed: the library no longer logs by default. `handle` and `Pipeline` stay silent unless given `onError` or `onFault`; `@stateforge-labs/harness-hooks-server` passes both and logs as before.

### `@stateforge-labs/harness-hooks-server`

- Changed: the server runs on `createHookHandler` and `serveBun` from the `./endpoint` subpath. `HookServerBuilder.build()` is now asynchronous and returns the running endpoint (`address` and `close()`) instead of the `Bun.serve` server. The `ipaddr.js` dependency is gone.
- Added a k6 load test, `load/hook-load.js`, for 10 and 50 simulated agents (documented in `load/README.md`; k6 2.3.0 is pinned in `mise.toml`).
- Added `HOOK_SOCKET`: serve on a unix socket (created user-only, a stale socket file is removed on start) instead of a TCP port.
- Installer: `--shim auto|curl|ts` picks the curl shim (the default when curl 7.55.0 or later is on PATH) or the TypeScript shim, `--shim-dir` sets where the script is written, and `--socket` points the shim and the service unit at the unix socket. `claude --apply` writes the curl script only. The installer picks the token mechanism from the curl on PATH: the environment mechanism on 8.3.0 or later; on 7.55.0 up to 8.3.0 a header file `harness-hooks-<harness>.header` (mode 0600, next to the script, written from `HOOK_TOKEN` when one is set) or no mechanism when none is set. `--shim curl` and `--socket` stop with a message on curl older than 7.55.0 or no curl, and `auto` then picks the TypeScript shim.

## harness-hooks 0.2.0, harness-adapters 0.1.0 - 2026-11-09

### `@stateforge-labs/harness-hooks`

- **Breaking:** the package ships only the build: `dist/`, `schemas/`, `README.md` and `LICENSE`. Bun now runs `dist/` too; the `bun` export condition is gone (inside the repository the `stateforge-source` condition points at `src/`).
- **Breaking:** `fixturesDir` and the `./fixtures/*` subpath are removed. The fixtures stay in the repository under `packages/hooks/fixtures/`.
- Export the zod schemas, enums, hook names and tool inputs of every harness from the index.
- The Claude tool-input table is exported as `claudeToolInputs`, with `anyToolInput` (any tool input record) and `checkToolInput` (the refinement for a tool input). These three names have no harness prefix in the index, unlike the other exports of their kind.
- Tool name constants expanded for Claude, Codex and OpenCode, with the names each harness and version emits.

### `@stateforge-labs/harness-adapters`

- The package ships only the build: `dist/`, `README.md` and `LICENSE`.
- The package is public. It has one subpath per harness (`claude`, `codex`, `opencode`), the OpenCode store reader (`opencode/store`) and the TUI chrome (`tui`).
- Claude records: `readClaudeRecords()`, `parseClaudeRecord()`, the record and block types, the Claude enums, `humanPrompt()`, `toolUses()`, compaction helpers (`compactBoundary()`, `compactSummary()`, `compactionFailed()`, `transcriptHasCompactBoundary()`), `isNoise()`, `awaySummary()` and `unwrapPastedContent()`.
- Claude background tasks and sessions: `scanClaudeBackground()` and `claudeSessionIdOfPid()`.
- Claude locate: `claudeHome()`, `claudeProjectsRoot()`, `listClaudeTranscripts()` and `locateClaudeTranscript()`.
- Claude usage and context: `claudeContextUse()`, `claudeContextWindow()` (the `[1m]` marker anywhere in the id selects the 1,000,000 window) and `stripClaudeContextSuffix()`.
- Claude launch: `claudeHeadlessArgs()`, `parseClaudeResult()`, `CLAUDE_BINARY` and `CLAUDE_NESTED_ENV`.
- Codex rollouts: `listRollouts()`, `readRollout()`, `parseRolloutRow()`, `findRolloutByCwd()`, `rolloutMeta()` and `sessionIdOfRolloutPath()`, with the row types and the Codex enums.
- Codex open work: `openWork()` reports open calls, running cells and the turn start.
- Codex exec and usage: `codexExec()`, `codexVersionArgs()`, `parseCodexVersion()`, `readLastMessage()`, `CODEX_UNUSED_FEATURES`, `tokenCounts()` and `contextUsage()`.
- Tool facts for Claude and Codex: `claudeToolClass()`, `claudeToolTarget()`, `codexToolClass()`, `codexToolTarget()` and `parseCodexToolCall()`.
- OpenCode launch: `opencodeArgs()`, `opencodeHermeticEnv()`, `opencodeSessionListArgs()`, `opencodeSessionDeleteArgs()`, `parseSessionList()`, `parseOpencodeStream()` and `readOpencodeStream()`.
- OpenCode usage and catalogue: `messageUsage()`, `modelRef()`, `opencodeModelsFile()` and `readOpencodeCatalogue()`.
- Shared core readers used by every harness module: row parsing, enum observation, unknown tallies and file listing.
- OpenCode parts and messages: `parsePart()` and `parseMessage()` report unseen types and statuses as issues, `isToolInFlight()` and `humanText()`. `openOpencodeStore()` reads the database read-only with `node:sqlite` and returns `null` when it cannot open it.
- Tool facts per harness: `toolClass()` (shell, read, edit, web, agent, other) and `toolTarget()` (the file or pattern a tool acts on). Codex exec sources are parsed for shell, apply_patch and web uses.
- TUI screen chrome per harness: `CLAUDE_TUI_CHROME`, `CODEX_TUI_CHROME`, `OPENCODE_TUI_CHROME`, `tuiChrome()` and `isChromeLine()`. Claude's list is the one the screen reader used; Codex and OpenCode lists come from their idle screens, so a Claude footer is no longer chrome for them.
- `adapterEnv()` resolves `HOME`, `XDG_DATA_HOME` and `CODEX_HOME` with their defaults. It is the only environment reader in the package.

## 0.1.0 - 2026-11-08

The first version. It ships the following.

### `@stateforge-labs/harness-hooks`

- Neutral hook events and replies, shared by every harness.
- Per-harness decode and encode for Claude Code, Codex and OpenCode, with zod schemas for each event.
- A middleware pipeline with per-layer timeouts and fault modes (`skip` or `deny`), a built-in policy layer and a worktree layer.
- `handle()`, which never throws: a broken adapter answers `{}`.
- The command shim (`@stateforge-labs/harness-hooks/shim`), which fails open by default and can fail closed.
- The OpenCode plugin (`@stateforge-labs/harness-hooks/opencode-plugin`).
- Captured and synthetic fixtures, and JSON Schema per harness event.
- A Node build in `dist/` for Node 22 or later.

### `@stateforge-labs/harness-hooks-server`

- The HTTP server on `POST /hook/<harness>`, with `GET /healthz`.
- Admission by bearer token, or loopback only with loopback `Host` and JSON content type checks.
- A JSONL event log that writes an allowlist of fields, with rotation.
- Graceful shutdown on SIGTERM and SIGINT.
- Middleware modules loaded from `HOOK_MIDDLEWARE`.
- The installer for Claude Code, Codex, OpenCode and the systemd user service.

### `@stateforge-labs/harness-adapters`

- Private workspace package, not published.
