# harness-kit architecture

This page spans the packages. Each package's own README says what it exports, its scripts and its tests:
[`@stateforge-labs/harness-hooks`](../packages/hooks/README.md) (library), [`@stateforge-labs/harness-hooks-server`](../packages/hooks-server/README.md)
(the HTTP service), [`@stateforge-labs/harness-adapters`](../packages/adapters/README.md) (the public package for harness knowledge that is not a hook). Paths below are from the repo root.

One server receives the hook events of several coding-agent harnesses (Claude Code, Codex, OpenCode), checks what they send, logs
metadata and answers with the harness's own response format. The core knows no harness; each harness is an adapter plugged into one port.

## Request path

```text
harness ──(client)──> POST /hook/<harness> ──> admission ──> adapter.decode ──> middleware ──> policy ──> adapter.encode ──> harness
                                                  │               │                  (pipeline)                    │
                                              401/403/415   validate + log meta                       per-harness output rules
```

| Step | Where | What it does |
| --- | --- | --- |
| Route | `packages/hooks/src/endpoint/handler.ts` (served by `packages/hooks-server/src/server.ts`) | `POST /hook/<harness>` (exact shape); `/hook` alone is the Claude route; `/healthz`; anything else 404/405. The adapter registry is a `Map`, so a prototype key in the URL (`/hook/constructor`, `/hook/__proto__`) never resolves to an adapter. |
| Admission | `packages/hooks/src/endpoint/admission.ts` | With a token: the bearer must match, and nothing else is needed, because a web page cannot add an `Authorization` header without a CORS preflight. Without one the server is open on loopback, which a page in the user's browser can also reach, so it also requires a loopback `Host` (stops DNS rebinding) and a JSON content type (a cross-site form or no-cors fetch cannot send one). A non-canonical `Host` is 403; one that makes the request URL unparseable is 400; never a 500 or an answer. In `trusted-proxy` mode (a gateway in front) there is no token or `Host` check: the uid header must be present and well formed (401), a JSON content type is required (415), and the identity is read from the configured headers only. Runs **before** the harness lookup, so an unauthenticated caller cannot learn which harnesses exist. |
| Decode | `adapter.decode(raw)` | Validates the payload with the event's zod schema (reports `missing` and `wrong_type`, never rejects), builds the neutral event and the log metadata. |
| Middleware | `packages/hooks/src/core/pipeline.ts` | The layers registered with `HookServerBuilder.use()` or `HOOK_MIDDLEWARE`; the built-in policy is always the innermost one (see Middleware below). |
| Policy | `packages/hooks/src/core/policy.ts` | Pure: neutral event + the adapter's rules to context text only. Deny, continue and allow come from consumer layers, never from the policy (ADR 0003). |
| Encode | `adapter.encode(reply, raw)` | Turns the reply into the harness's response, following its per-event output rules. |
| Log | `packages/hooks-server/src/log.ts` | One JSONL line per request: harness, event, session, labels and counts. What may be written is an allowlist ([ADR 0004](decisions/0004-the-log-is-an-allowlist.md)). |

`packages/hooks/src/handle.ts` `handle()` wraps decode, the pipeline and encode: if any of them throws, the answer is `200 {}`. A broken adapter never stops an agent.
The exception is a pipeline built to fail closed (a layer with `onFault: { deny }`): if decode or the pipeline throws, `handle()` encodes that deny.

**The log writer.**
- Every write goes through one chain, so appends never overlap and a rotation never races an append. One failed write does not break the
  chain, and write failures never reach the hook response.
- The line is built before it is queued, so the queue holds small strings and not request bodies.
- Rotation keeps one old generation (`.1`), so disk use stays near twice `HOOK_LOG_MAX_BYTES`; one line bigger than the cap is written on
  its own. The main file is briefly absent between the rename and the next append. A failed rotation keeps appending and says so on stderr.

**Shutdown** (`packages/hooks-server/src/shutdown.ts`).
- On SIGTERM or SIGINT the server stops accepting, flushes the queued log lines and exits 0.
- Requests still open after `HOOK_SHUTDOWN_GRACE_MS` are closed and the exit code is 1; the queued lines are written either way.
- A second signal exits at once.

## Middleware (`packages/hooks/src/core/pipeline.ts`)

Every event passes through a pipeline between decode and encode. A layer is `(ctx, next) => NeutralReply`, where `ctx` is the neutral
`event`, the adapter's `rules` and the native payload `raw` (read-only; it holds prompts and tool input, so never log or forward it whole).

- **Order is outside-in, like Koa.** The first layer registered runs first and wraps the rest. The server registers the consumer layers,
  then `worktreeLayer` (Claude's own worktree behaviour, 60 s timeout, ADR 0005), then `policyLayer`, so the policy is always the
  innermost, every layer can see and change what it said, and a consumer that answers a worktree event first keeps the default from
  acting. `defaultPipeline()` has the same two built-in layers.
- **A layer can** call `next()` and add to its reply, replace it, or not call `next()` and answer alone. `next()` is memoised: calling it
  twice runs the layers below once. `mergeReplies` joins two contexts with a blank line; `onKinds(kinds, mw)` limits a layer to some events.
- **Fault mode per layer.** `pipeline.use(layer, { timeoutMs, onFault })`. A layer that throws, rejects or works longer than its timeout
  is, with `onFault: "skip"` (the default, and the only mode `HOOK_MIDDLEWARE` layers get), skipped: the answer is what the layers below
  decided, so a broken layer never stops an agent. With `onFault: { deny: { reason, hint? } }` the answer is that deny (StateForge's
  `state-unavailable`). Faults go to `PipelineOptions.onFault` (stderr by default).
- **A layer's timeout counts only its own work.** The clock stops while the layer waits on `next()` and starts again when the layers below
  answer, so a slow layer below cannot trip the timeout of a healthy one above it. The worst case for one event is the sum of all layer
  timeouts; that sum is what the timeout ordering below compares.
- **A throwing fault reporter is contained.** `PipelineOptions.onFault` (default `console.error`) is called inside a try/catch, so a
  reporter that throws cannot change the answer or break the pipeline; its error is dropped (`contract-v1-pipeline.test.ts`).
- **Deny wins.** Whatever a layer returns, a deny that came from the layers below it stays in the answer (the pipeline puts it back).
  This holds for layers that call `next()`: an outer layer that answers alone never runs the layers below it, so a layer that must
  always be consulted (StateForge's snapshot layer) is registered outermost.
  `mergeReplies(below, mine)` keeps `below`'s deny and continue, joins the contexts (below first) and keeps `allow` from either; that is safe because no adapter encodes allow next to a deny.
- **Order through the server.** With `HOOK_MIDDLEWARE=A,B`, B is inside A, so B's text is added first and A's last.
- **Two ways in.** In code: `new HookServerBuilder().use(mw)`. In a running server: `HOOK_MIDDLEWARE=/abs/a.ts,/abs/b.ts`, each module's
  default export a `Middleware` or an array of them; a module that fails to import, or exports anything else, is a start-up error naming the file (exit 2), never a silent skip. Module loading runs
  arbitrary code and is a service feature only .
- **Same layer, every harness.** A layer returns a `NeutralReply`; each adapter encodes it by its own rules (the matrix below), so one
  layer reaches all three harnesses. Tool names still differ per harness (`mcp__sf__submit` on Claude Code and Codex, `sf_submit` on
  OpenCode), so a layer that matches tool names is built once per harness.

## Contract v1 (ADR 0001)

The neutral event carries `session` (the harness's session id or null) and, on tool events, `tool { name, callId }`. `callId` is
`tool_use_id` on Claude Code and Codex (on Codex it equals the MCP `_meta.callId`), and on OpenCode the hook's `id`
(`source.id` on `permission.evaluate`): the model's tool-call id, which never reaches an MCP server, and which calls made inside codemode's
`execute` share with the outer call. Tool arguments are not on the event.

`NeutralReply` is `{ context?, deny?: { reason, hint? }, continue?: { reason, missing? }, allow?: true }`. The consumer writes all prose;
the adapters only lay it out: a deny is `reason`, then `hint` on its own line (`denyText`); a continue is `reason`, then `- item` per
missing item (`continueText`).

### What each reply field becomes

| Neutral kind (native) | `deny` | `allow` | `continue` | `context` |
| --- | --- | --- | --- | --- |
| pre-tool, Claude/Codex `PreToolUse` | `hookSpecificOutput { hookEventName, permissionDecision: "deny", permissionDecisionReason }`; wins over context | not encoded (it would skip the user's own permission prompts) | not encoded | `hookSpecificOutput.additionalContext` |
| pre-tool, OpenCode `tool.execute.before` | `{ deny: text }`; the plugin throws it | not encoded | not encoded | not encoded |
| permission-request, Claude/Codex `PermissionRequest` | `hookSpecificOutput { hookEventName, decision: { behavior: "deny", message } }` | `hookSpecificOutput { hookEventName, decision: { behavior: "allow" } }`; deny wins. Only `behavior` and `message` are ever written: Codex fails closed on `updatedInput`, `updatedPermissions` or `interrupt: true` (pinned output schema) | not encoded | not encoded |
| permission-request, OpenCode `permission.evaluate` | not encoded in v1 (the pre-tool deny refuses the call) | not encoded | not encoded | not encoded |
| stop, Claude/Codex `Stop`; subagent-stop, Claude/Codex `SubagentStop` | **not encoded**: a block means "go on", the opposite of a deny | not encoded | `{ decision: "block", reason }` | not encoded (context on Stop is itself a continuation) |
| stop, OpenCode `session.experimental.idle` | not encoded | not encoded | `{ continue: text }`; the plugin sends it as a synthetic user message, at most `HOOK_PLUGIN_MAX_CONTINUES` (8) times in a row per session (the cap Claude Code puts on Stop continuations), so a layer that always says continue cannot loop forever. The count resets when an idle is not continued; a failed continuation lets the session stop. Idle is the stop point because OpenCode awaits that hook; `session.execution.*` are events the plugin cannot answer | not encoded |
| session-start, subagent-start (Claude, Codex); prompt-submit (Claude, Codex) | not encoded | not encoded | not encoded | `hookSpecificOutput.additionalContext`, as before v1 |
| session-start, subagent-start, OpenCode `session.context` | not encoded | not encoded | not encoded | `{ context: text }`; the plugin adds it to the model request's system text as a `{ type: "text", text }` part |
| every other event | not encoded | not encoded | not encoded | not encoded |

Evidence per row, by harness:

| Shape | Claude Code | Codex 0.167.0 | OpenCode 2.2.6 |
| --- | --- | --- | --- |
| pre-tool deny | documented (Claude Code hook-surface study specs) | captured, `codex/q4-deny-and-stop`; live through the product, `codex/v1-live-deny-continue` | captured, `opencode/q4-throw-deny`; live, `opencode/v1-live-deny-continue` |
| permission-request allow | documented | captured, `codex/q1-permission-allow` | n/a |
| permission-request deny | documented | live, `codex/v1-live-perm-deny` | n/a |
| stop continue | documented | captured, `codex/q4-deny-and-stop` | captured, `opencode/q4-idle-continue` |
| subagent-stop continue | documented | pinned output schema | n/a |

### Timeout ordering

Each stage must give up before the one that called it, with a margin, or the caller decides first:

**sum of layer timeouts < shim or plugin timeout < harness hook timeout.**

| Stage | Default | Set by |
| --- | --- | --- |
| A layer's own work | 2000 ms | `LayerOptions.timeoutMs`, `PipelineOptions.timeoutMs`, `HOOK_MIDDLEWARE_TIMEOUT_MS` |
| The service's pipeline (n `HOOK_MIDDLEWARE` layers + the built-in policy) | at most (n + 1) × `HOOK_MIDDLEWARE_TIMEOUT_MS`; with the defaults, n ≥ 2 already exceeds the shim's 5000 ms, so lower the layer timeout or raise the shim's | |
| Shim (`HOOK_SHIM_TIMEOUT_MS`), plugin (`HOOK_PLUGIN_TIMEOUT_MS`) | 5000 ms | environment |
| Install bundle's compiled client (`harness-hooks hook`, the binary path) | The hook's own deadline (`HOOK_SHIM_TIMEOUT_MS`, 5000 ms): it asks the agent, starts it when down, falls back to one direct call, and always exits 0 with `{}` at worst. The agent's loopback relay (Claude http hooks) answers 200 `{}` on any upstream failure | |
| Install bundle's `run-shim.sh` (the shim path: platforms without a binary, or events the matrix leaves on the shim) | No bound of its own: it reads `HOOK_RUNTIME` and `exec`s the shim, so the shim's timeout applies. With no usable runtime it prints `{}` and exits 0 at once. At `SessionStart` it starts the checksummed refresh fully detached (at most once a day once a refresh reached the server, and at most every 15 minutes while it does not) and does not wait for it, so the refresh adds no time to the hook | `client.env` (`HOOK_RUNTIME`), `HOOK_REFRESH_INTERVAL_S`, `HOOK_REFRESH_RETRY_S` |
| Codex handler `timeout` | its own default | `hooks.json`; set it well above the shim's (a late Codex hook fails **open**) |
| Claude Code | its own hook `timeout` (the installer writes 10 s); a non-2xx or unreachable http hook is non-blocking by default. PreToolUse goes over HTTP, not the shim, so `HOOK_SHIM_FAIL` does not cover it: fail-closed there is Claude's own `onFailure: "block"` (per its docs) | settings |
| OpenCode | waits as long as the hook takes (75 s seen) | none; the plugin's timeout decides |

A pre-tool layer registered with `onFault: { deny }` that times out was refused on a live Codex run (`codex/v1-live-fault-deny`).
When the shim or plugin gives up, it answers `{}` (fail open, the default) or, with `HOOK_SHIM_FAIL=closed` / `HOOK_PLUGIN_FAIL=closed`,
a refusal on the pre-tool events (and on `PermissionRequest` for the shim). An engine that a layer calls (StateForge's snapshot engine)
must have its own bound below that layer's timeout.

### Stock layer

`toolAllowlist({ allow, deny })` (`packages/hooks/src/core/layers.ts`), opt-in: denies pre-tool and permission-request events for a tool
not on the list (or with no tool name), without asking the layers below (their deny would win anyway), and answers allow on
permission-request for a listed tool. It is the second line behind each
harness's built-ins-off configuration, and it refuses Codex `request_user_input` and
`request_user_input_async` unless they are listed (maintainer decision 2026-11-07). Names are the harness's own (`mcp__sf__x` vs `sf_x`).

## The port (`packages/hooks/src/port.ts`)

```ts
interface HarnessAdapter {
  id; rules;
  decode(raw): Decoded;           // event | null, known, missing, wrong_type, meta
  encode(reply, raw): unknown;    // the body to send back
  common(raw): Common;            // event, session, agent, tool: the fields every log line carries
  jsonSchemas(): Record<string, unknown>;
}
```

Neutral kinds (`packages/hooks/src/core/event.ts`): `session-start`, `session-end`, `prompt-submit`, `pre-tool`, `post-tool`, `post-tool-failure`,
`permission-request`, `subagent-start`, `subagent-stop`, `stop`, `pre-compact`, `post-compact`, `worktree-create`, `worktree-remove`,
`other`. A kind comes from the native event **name**, so a damaged payload never changes it, with one exception: OpenCode's
`session.context` is `subagent-start` when it carries a string `parentID` and `session-start` otherwise (the plugin sends it; both
kinds only add context). A subagent spawn is a `pre-tool` event with an optional `spawn { brief, model }`; a worktree event carries
`worktree { cwd, name?, path? }`.
A native event with no shared meaning is `other`: it is still validated, logged and answered.

## Adapters

Each lives in `packages/hooks/src/adapters/<harness>/`: `adapter.ts`, `names.ts` (every hook name and the spawn tool name, as constants), `output.ts` (Claude, Codex: where each reply field goes), `common.ts` (envelope keys), `enums.ts` (every closed value set), `events/<Event>.ts`
(zod schema), `handlers/<Event>.ts` (log metadata), `neutral.ts` (kind table), `spawn.ts`. `packages/hooks/scripts/gen-registry.ts` generates
`handlers/index.ts` and `schemas.ts`; `packages/hooks/scripts/gen-json-schema.ts` writes `packages/hooks/schemas/<harness>/`.

| | Claude Code | Codex | OpenCode |
| --- | --- | --- | --- |
| Transport | HTTP hooks in settings; `packages/hooks/clients/shim` for SessionStart and Setup (cannot be http). Installed clients: see [Transports](#transports-and-install-negotiation) | command hooks via `packages/hooks/clients/shim/hook-shim.ts --harness codex`. Installed clients: see [Transports](#transports-and-install-negotiation) | `packages/hooks/clients/opencode/plugin.ts` (in-process, POSTs) |
| Events | 33 | 14 | 15 (6 hooks, 9 lifecycle events) |
| Event name in the body | `hook_event_name` | `hook_event_name` | `hook_event_name` set by the plugin (`tool.execute.before`) |
| Spawn tool | `Agent` (`subagent_type`, `model`) | `collaborationspawn_agent` (`message`; model unresolved) | `subagent` (`prompt`, optional `model`) |
| Answers | Rules text for Delegation (model-specific); contract v1 replies | Rules text for Delegation on `SessionStart` and `SubagentStart` (no model named); contract v1 replies | Rules text on `session.context` (no model named); deny and continue, acted on by the plugin |
| Fixtures | 82, captured | 23 (22 captured, 1 synthetic) | 25 (21 captured, 4 synthetic) |

Every harness has rules text; every other event is answered passively
([ADR 0003](decisions/0003-the-server-observes-and-never-blocks-on-its-own.md)). Codex's and OpenCode's rules are Claude's without the
Claude-only parts (the Haiku model, forks, the advisor) and name no model: whether a Codex spawn can request one is unresolved, and the
maintainers have not picked an OpenCode subagent model.

### Claude Code notes

- **Per-tool `tool_input`** (`tool-input.ts`): shapes come from the 27 `PreToolUse` captures plus the other tool events. The keys listed
  are the ones every captured call carried; extra keys are allowed, and an unlisted tool accepts any object. `tool_response` differs per
  tool and is never inspected; it only has to be present where the event carries it. These checks are code, so the generated JSON Schema
  does not include them.
- **Fields typed looser than the captures** (so they never log a false `wrong_type`):
  - `PreModelSwitch`/`PostModelSwitch` `from_model` may be null. It was always a string in the 4 `PreModelSwitch` and 3 `PostModelSwitch`
    payloads, so null is unresolved.
  - `SubagentStop` `last_assistant_message` is optional: seen in 20 of 21 payloads, so judged required, but one capture lacked it.
  - `UserPromptExpansion` `prompt_id` and `permission_mode` are optional (the spec marks them so), though every capture had them.
- **What a reply can do per event** (from the hook specs; "measured" means a capture showed it). The handlers use none of this beyond the
  three context events:

| Event | What a reply can do | Measured |
| --- | --- | --- |
| `SubagentStart` | context only; cannot block | `systemMessage` shows only as a subagent-transcript `hook_system_message` and never reaches the model; `continue: false` does not stop the subagent (captures SubagentStart-1, -4, -5). Strings over 10,000 chars are spilled to a file, not truncated |
| `UserPromptExpansion` | block or add context | `hookSpecificOutput.additionalContext` is injected (UserPromptExpansion-8); a top-level `additionalContext` is not (-9) |
| `TaskCreated` | exit 2 or `decision: "block"` cancels the task; `additionalContext` is not a documented output | block cancels (TaskCreated-5) |
| `TaskCompleted` | `continue: false` only from a teammate turn-end; ignored when `TaskUpdate` triggers the event | capture 7 consistent |
| `PreCompact` | `decision`/`reason` can abort a manual compaction; an HTTP `hookSpecificOutput` is rejected | abort captured |
| `PermissionDenied` | fires only in auto mode, when it denies a tool call (with or without a classifier verdict); only `hookSpecificOutput.retry` is read, and it is ignored when there was no classifier verdict | |
| `StopFailure` | output ignored except `terminalSequence` (interactive only) | |
| `InstructionsLoaded` | async; all JSON output discarded | |
| `CwdChanged` | no decision control | a `hookSpecificOutput` reply was not surfaced (CwdChanged-3) |
| `WorktreeCreate` | over HTTP the answer must carry `worktreePath`, or creation fails | `worktreeLayer` creates the worktree and answers its path (ADR 0005); live with `claude -p -w` |
| `WorktreeRemove` | a successful answer counts as removed; nothing else is read | `worktreeLayer` removes it (ADR 0005) |

### Codex notes

- **Source:** the 13 pinned command input schemas (`*.command.input.schema.json`, openai/codex @ `57e64682f8ef83c09cc868c39010733dd6760805`,
  plus real payloads). Fourteen events, because `PreModelRequest` and `PostModelRequest` are the two `oneOf` branches of
  the one `model-request` schema. Neither takes a matcher, and `PreModelRequest` has no keys beyond the shared ones.
- **Envelope:** `session_id`, `transcript_path`, `cwd` and `hook_event_name` are required in all 13 schemas (`model-request` types the path
  as `AbsolutePathBuf`, still a string). Everything else is per event. `turn_id` is a Codex extension that exposes the active turn to
  turn-scoped hooks, not part of the envelope.
- **JSON Schema mapping:**
  - `NullableString` is a required key with a nullable value.
  - A JSON Schema `true` is a required key with any value.
  - A key with a schema default (the `PostModelRequest` counts) is optional.
  - `agent_id` and `agent_type` are required on `SubagentStart` and `SubagentStop`, because those schemas list them, though they are
    optional elsewhere.
  - The `SessionEnd` reason is `const "other"` and the only value seen, but it is typed as a string.
- **Kinds:** `PreModelRequest`, `PostModelRequest` and `Interrupt` have no neutral meaning (`other`).
- **Closed sets seen** (the rest only listed by the schema): `SessionStart` source `startup` and `compact`, compaction trigger `auto`,
  `agent_type` `default`.
- **Spawn:** the brief is read from `tool_input.message` of `collaborationspawn_agent` with plain reads that cannot throw. The model is
  reported null because the one capture named none (capture "subagent"); see Unresolved.
- **Output:** `additionalContext` is written only on `PreToolUse`, `SessionStart`, `SubagentStart` and `UserPromptSubmit`. The output
  schemas also define `hookSpecificOutput` for `PostToolUse` and `PermissionRequest`; the adapter writes only the contract v1
  `PermissionRequest` decision there. Every other event, `SessionEnd` included (it has no output schema), is answered `{}`.

### OpenCode notes

- **No typings:** 2.2.6 ships none for its hooks, so every closed set in `enums.ts` is what the captures showed, not
  exhaustive:
  - permission effect: only `allow` (every capture ran with `--auto`);
  - tool status: only `completed` (a failed tool call was never captured);
  - interrupt source: only `user` (SIGINT of `opencode run`);
  - permission source type: `tool`;
  - prompt delivery: `steer`.
- **Envelope:** the plugin adds `hook_event_name` (the hook name, `tool.execute.before`, or the event type, `session.created`) and
  `session_id`, a copy of OpenCode's own `sessionID`, so every harness's body has the same session key. The rest is OpenCode's payload or
  event data, untouched:
  - `tool` is the tool name and `agent` the agent name (`build`, `general`);
  - on `permission.evaluate`, `action` names the permission: the tool name for MCP tools (`probe_echo`), or an open set of capability
    names for built-ins (`shell`, `read`, `edit`, `subagent`). The call id is in `source.id`.
- **Kinds:**
  - `session.context` is `session-start`, or `subagent-start` when it carries `parentID`. It is the one start event per session: the
    plugin sends it once, before the session's first model request.
  - `session.created` is `other`. It is an event-stream notice, and `opencode run` never sends one for the root session; the log shows a
    child as `is_child`.
  - `session.experimental.idle` is `stop`.
  - `session.execution.started/succeeded/failed/interrupted` are `other`.
- **Failures:** `session.execution.failed` carries `error: { type, message }`. Only `provider.no-route` was captured (capture
  "bad-model", a model that does not exist), and only `error.type` is logged (as `error_type`).
- **Compaction:** the `session.compaction` hook never fired in a capture, and `session.compaction.started/ended/failed` were seen only as
  names in the binary. All four type only the envelope (see Unresolved).
- **Spawn:** tool `subagent`, input `{ agent, description, prompt }`, plus an optional `model` written `provider/model`. Capture
  "subagent-model" asked for `opencode-go/beam-free` and the key arrived with that value.
- **Rules (`session.context`):** OpenCode's `ctx.session.hook("context", ...)` runs before every model request with
  `{ sessionID, agent, model: { id, providerID, variant }, system, messages, options, tools }`; `system` is an array of
  `{ type: "text", text }` parts, and a pushed part reaches the model, in a subagent's session too (captures
  `context-hook`, `context-hook-subagent`). The payload carries no parent id, so the plugin learns it from the child's `session.created`
  event, which arrived about 16 ms before the child's first model request. For a session it has not seen there, the plugin waits up to
  300 ms for that event, so a root session pays the wait once. It then posts a slim `session.context`
  (`sessionID`, `agent`, `model { id, providerID }`, `parentID` when a child; never the system text, messages or tools), caches the
  answer for the session, and pushes it on every model request, because the system text is rebuilt each time. A server that does not
  answer adds nothing; the request goes on, and that session stays without rules (the failed answer is cached too).
- **Plugin form:** an object with `id` and `setup(ctx)`, verified on 2.2.6. Registering an unknown hook name does not fail, so a name
  that never fires looks the same as one that works. Only names seen firing are treated as verified (`session.compaction` stays
  registered but unseen). One hook failing to register does not stop the others, and without an event stream the hooks still work.

### Validation never rejects

A schema reports; it does not decide. A missing key, a wrong type or a value outside a closed set is written to the log
(`missing`, `wrong_type: ["path: expected string"]`, `["path: invalid_value"]`) and the request is answered as usual, because a new
harness version must never stop an agent. Value sets are zod enums in one `enums.ts` per harness; a set that was only "seen so far" says so.
A validation result carries dotted paths and expected types, never values, which is why it may be logged. The JSON Schemas under
`packages/hooks/schemas/` are generated from the zod schemas (draft 2020-12) for documentation only; checks that are code are not in them.

## harness-adapters (`packages/adapters/src/`)

The public package holds the harness knowledge that is not a hook. It imports `@stateforge-labs/harness-hooks` and nothing else from the
repository, and it reads no environment variable outside `src/env.ts`.

```text
packages/adapters/src/
  index.ts          package root: cross-harness facts, adapterEnv, EnvVar
  env.ts            the only process.env reader (HOME, XDG_DATA_HOME, CODEX_HOME)
  constants.ts      path constants
  claude/index.ts   Claude Code module   (@stateforge-labs/harness-adapters/claude)
  codex/index.ts    Codex module         (.../codex)
  opencode/index.ts OpenCode module      (.../opencode)
  opencode/parts.ts  OpenCode parts and messages, in-flight tools, human text (.../opencode)
  opencode/store.ts OpenCode store reader, the only node:sqlite importer (.../opencode/store)
  tui/chrome.ts     TUI screen chrome per harness (.../tui): CLAUDE/CODEX/OPENCODE_TUI_CHROME, tuiChrome, isChromeLine
  tui/constants.ts  the chrome patterns
  tui/index.ts      re-exports the chrome module
```

Each module is a subpath export, so a consumer that imports only one harness never loads another's code or `node:sqlite`.

The runtime (`@stateforge-labs/harness-adapters/runtime`) starts every harness process through an injected `ProcessRunner`, set by `RuntimeConfig.spawn`. The default, `nodeRunner` in `packages/adapters/src/driver/node-defaults.ts`, starts each process detached in its own process group, so a timeout or abort signals the whole group. Tests inject `fakeProcessRunner` instead, which replays scripted output without starting a process, so the driver logic runs with no harness installed.

### The agent facet (`packages/adapters/src/agent/`)

`runtime.agent(id, options)` builds an `Agent` for one harness; its runs go through the vendor SDK engine of that harness, never the CLI engine.

```text
runtime.agent(id, options)
  prepare.ts   checks options once: credential, closed env, directories, tools, capability cells; builds the child env and the redaction set
  facet.ts     launch(): timeouts, abort sources, the single terminal event, settled, recovery of a missing session, cancel
  fold.ts      the event channel, engine settling and redaction of the terminal result
  engine.ts    the seam an SDK engine implements (AgentEngineImpl)
  hooks/       the hook callbacks that call harness-hooks handle() in process; the emulated session-start; the command-hook wiring
claude/engines/sdk.ts   the Claude engine: lazy dynamic import of the vendor SDK, process spawner, process-tree reap, store adapter, decoder
```

- **One boundary to the vendor SDK.** Only `src/claude/engines/sdk.ts` names the SDK package, and only inside a dynamic `import()` in the engine's `start`. The
  boundary check fails any other file that names an SDK package and any built declaration that does.
- **Closed by construction.** The child environment is built from the credential, the caller's `env.set`, the bearer slots, `HOME` and `TMPDIR`; the SDK
  is given no settings sources, no built-in tools when the policy turns them off, and strict MCP config. Directories come from the caller; none is created.
- **One terminal event.** `launch()` pushes `finished` exactly once, then resolves `settled`; `cancel()` resolves after that and after the engine's `done`,
  which on the Claude engine settles only once the child process tree is gone.
- **Hooks are the caller's.** The caller passes a `harness-hooks` `Pipeline`; the engine calls `handle(adapter, payload, pipeline)` from the SDK hook
  callbacks. The library builds no layer and opens no port.
- **Capability cells carry the measurements.** The Claude SDK column is `supported` where a dated measurement exists; the record is in
  [`packages/adapters/docs/agent.md`](../packages/adapters/docs/agent.md). Any other harness's hook points are `unmeasured`.
- **Tests.** `./testing` ships `fakeAgentEngine`, `fakeClaudeQuery` and `agentContract`; the same contract runs against the fake engine and the real facet over a scripted SDK stream.

## Configuration (`packages/hooks/src/env.ts`)

Every environment variable is named, defaulted and parsed in one module, `packages/hooks/src/env.ts` (`EnvVar`, `EnvDefault`, `FailMode`),
and it is the only file that touches `process.env`. Each consumer gets a typed view of it: `shimEnv()`, `pluginEnv()`, `installEnv()`,
`captureEnv()`, and the server's `new ServerConfig()` (`packages/hooks-server/src/config.ts`), which validates the server's variables with
zod and throws `ConfigError` (exit 2, message never contains the token). Tests set variables with `setEnv()` and spawn children with
`processEnv()`.

Server:

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | 8787 | 0 asks the system for a free port |
| `HOOK_HOST` | 127.0.0.1 | non-loopback needs `HOOK_TOKEN` |
| `HOOK_TOKEN` | empty | bearer token; empty means loopback only |
| `HOOK_LOG_FILE` | `./data/events.jsonl` | rotates to `.1` at `HOOK_LOG_MAX_BYTES` (100 MiB) |
| `HOOK_LOG_PAYLOAD` | off | `1` also logs the full payload (debugging only) |
| `HOOK_MAX_BODY_BYTES` | 32 MiB | larger bodies get 413 |
| `HOOK_SHUTDOWN_GRACE_MS` | 5000 | wait for requests in flight before closing |
| `HOOK_MIDDLEWARE` | empty | absolute module paths, comma-separated; each exports a `Middleware` or an array |
| `HOOK_MIDDLEWARE_TIMEOUT_MS` | 2000 | a layer slower than this is skipped |

Clients (the shim and the OpenCode plugin read them on every call):

| Variable | Default | Meaning |
| --- | --- | --- |
| `HOOK_URL` | `http://127.0.0.1:8787` | the server |
| `HOOK_TOKEN` | empty | bearer token, never printed |
| `HOOK_SHIM_TIMEOUT_MS`, `HOOK_PLUGIN_TIMEOUT_MS` | 5000 | give up after this long |
| `HOOK_SHIM_FAIL`, `HOOK_PLUGIN_FAIL` | `open` | `closed` refuses the pre-tool call (and the shim's `PermissionRequest`) when the server fails |
| `HOOK_SHIM_DENY_REASON`, `HOOK_PLUGIN_DENY_REASON` | `harness-hooks: the hook server did not answer, ...` | the refusal text in closed mode |
| `HOOK_PLUGIN_MAX_CONTINUES` | 8 | continues in a row per session |
| `HOOK_SHIM_DEBUG` | off | `1` says on stderr why the shim failed |

Installer: `XDG_CONFIG_HOME`, `XDG_STATE_HOME`, `CODEX_HOME`. Research capture tool (`tools/capture-server.ts`): `CAPTURE_LOG`,
`CAPTURE_TOKEN`, `CAPTURE_RESPONSE`, `CAPTURE_RULES`.

Whole-number settings accept only plain digits inside their range. `""`, `" 80"`, `"0x10"`, `"1.5"` and `"-1"` are refused, because
`Number()` would turn `""` into 0 (a random port), `"0x10"` into 16 and `" 80 "` into 80. `ServerConfig` throws one `ConfigError` listing
every invalid setting (and, separately, refuses a non-loopback host with an empty token), so a `ServerConfig` that exists is a valid one.

Loopback is decided by `isLoopbackHost` in `packages/hooks/src/endpoint/loopback.ts` (`packages/hooks-server/src/net.ts` re-exports it), with `node:net` `isIPv4` and `isIPv6`, after the URL parser has split
`host[:port]`. Only canonical spellings are accepted (`localhost` in any case, `127.x.y.z`, `[::1]`). Anything the URL parser would rewrite or add
to is refused rather than interpreted (`127.1`, `0x7f.1`, `2130706433`, `[0:0:0:0:0:0:0:1]`, `[::ffff:127.0.0.1]`, `user@localhost`, a path
or query, `app.localhost`, `0.0.0.0`): real clients send the canonical form, and not guessing keeps the check small. No DNS lookup is ever made.
`HookServerBuilder` (`packages/hooks-server/src/server.ts`) wires config, adapters and the handler; `packages/hooks-server/src/shutdown.ts` drains the log on SIGTERM/SIGINT.

## Code conventions

- No comments in `packages/` or `tools/`. Why something is the way it is, and the evidence for it, lives in this page, the ADRs and the
  research studies.
- No string literal stands for a hook name, neutral kind, harness id or env variable in logic: hook names come from each harness's
  `names.ts` (`ClaudeHook`, `CodexHook`, `OpenCodeHook`), kinds and harness ids from `packages/hooks/src/core/event.ts` (`Kind`,
  `Harness`), variables from `packages/hooks/src/env.ts`.
- The OpenCode plugin (`packages/hooks/clients/opencode/`: `plugin.ts` entry, `hooks.ts`, `forward.ts`, `continues.ts`, `context.ts`)
  imports the shared modules like any other code; `bun scripts/install.ts opencode --apply` bundles it into one self-contained file,
  `plugins/harness-hooks.js`, because OpenCode loads plugins from its own folder.
- The shim (`packages/hooks/clients/shim/hook-shim.ts`) builds its fail-closed answer with the same encoder the server uses
  (`packages/hooks/src/adapters/hook-output.ts`).

## Tests

Service behaviour is tested end to end only: the real server over HTTP (`packages/hooks-server/test/e2e/harness.ts`). One fixture folder per harness (`packages/hooks/fixtures/<harness>/<Event>/NN-label.json`,
with `.expected.json` and `.log.json` snapshots and a `provenance.json`: `captured` or `synthetic (...)`). `packages/hooks-server/test/e2e/contract.test.ts` loops over the
adapter registry, so a new harness gets the same checks for free: answered as recorded, log line as recorded (timestamp and session id aside), every required key reported
missing, a retyped key reported, a value outside a set reported, no typed text in the log. Per-event files (`packages/hooks-server/test/e2e/events/<harness>/`) hold only what
is unique to an event.

The contract suite guards against a vacuous pass: every event whose schema has an enum key is exercised at least once (all fixtures are
scanned, because an optional enum key may be absent from the first), and an adapter with no fixtures is skipped, not passed. Snapshots pin
the server's behaviour, so a schema or refactor change cannot alter an answer without a visible diff; regenerate them only from trusted code.
Fixture ids repeat across harnesses, so log lines are matched by harness plus session id.

Deliberate deviations from "real server over HTTP", each because the thing under test has no HTTP surface:

| Test | Why |
| --- | --- |
| `packages/hooks-server/test/e2e/opencode-plugin.test.ts`, `opencode-plugin-acts.test.ts` | The plugin runs inside OpenCode, which cannot start in the suite without a model login: a fake plugin context, against the real server. The continue counter is per plugin module, so tests use distinct session ids. |
| The `permission.evaluate` case in `contract-v1-event.test.ts` | OpenCode encodes nothing there, so only the decoded event shows its tool (in-process `decode`). |
| `packages/hooks/test/contract-v1-pipeline.test.ts` | Per-layer `timeoutMs` and `onFault`, and `handle()`'s fail-closed path, are library API that `HOOK_MIDDLEWARE` cannot express. |
| `packages/hooks/test/log-meta-keys.test.ts` | It checks every handler's `meta` against the log line's field names; over HTTP a clash would only show as an overwritten field. |

Encoding is tested only over the wire (`contract-v1-encode.test.ts`, one server per `v1-*` middleware module). The shim is a process by
design and is tested only as one. Tests that need it shorten `HOOK_SHUTDOWN_GRACE_MS` and other timers.

The library's own tests (`packages/hooks/test/`) run its shipped files under Node, because StateForge imports the library from Node and
ships the shim to Node-only places (its agent sandbox): the shim with `node`, and the built `dist/` imported by name (so Node's
`exports` resolution must pick `dist/`, not `src/`) with every fixture answering its snapshot. `tools/check-boundaries.ts` runs before `bun test` and fails when a package reaches
into another's files, imports an undeclared package, or (hooks, adapters) uses a Bun API in shipped code.

## Clients

**Shim** (`packages/hooks/clients/shim/hook-shim.ts`):
- It reads one payload on stdin, posts it to `/hook/<harness>` and prints the answer. Failure modes are ADR 0003, point 4.
- It waits for the stdout write to finish before exiting, because exiting straight after a write to a pipe can cut the answer short.
- Its failure messages (`HOOK_SHIM_DEBUG=1`) never contain a header, so they cannot carry the token.
- It uses no Bun API. Node 22.18+ runs the `.ts` from a checkout, but an installed copy runs `dist/clients/shim/hook-shim.js`, because
  Node does not strip types under `node_modules`; `shimPath` picks the right one. `paths.ts` itself runs from `src/` (Bun) and
  `dist/src/` (Node).

**OpenCode plugin** (`packages/hooks/clients/opencode/`):
- It posts every forwarded hook and lifecycle event, then acts on the answer as the matrix above says.
- `session-rules.ts` handles the `context` hook: one slim `session.context` post per session, the answer cached and added to every
  model request's system text (OpenCode notes, Rules).
- It is bundled into one file at install time (see Code conventions).

**Developer installer** (`packages/hooks-server/scripts/install.ts`, `claude|codex|opencode`, run from a checkout against a loopback or socket server):
- Nothing changes without `--apply`.
- It never replaces a different existing file; it writes only when the file is absent and says what it did. The plugin bundle is the
  exception, because it is the installer's own file: it is updated, and an older `harness-hooks.ts` copy is removed so OpenCode does not
  load the plugin twice.
- Claude's settings are only printed, because they live in dotfiles.
- It is not the route to a machine without a checkout. That is the install bundle below (ADR 0006).

### Agent and login

The person logs in once. Every client call then carries the Authentik access token, which the shim fetches from a local agent and never
from a file or a helper ([ADR 0007](decisions/0007-one-authentik-login-per-person-a-local-agent-holds-the-token.md)). The provider is the
existing `mcp-gateway` (public, PKCE S256); its tokens are the ones the gateway already accepts.

- **Login** (`harness-hooks login`, bundle `agent/harness-hooks.mjs`, wrapper `bin/harness-hooks`): the device authorization grant first,
  which prints a verification URL and a user code and polls. `--browser` uses the authorization code grant with PKCE S256 and a one-shot
  listener on `127.0.0.1:<free port>/callback`. On success it stores the refresh token, starts the agent if it is not running, and prints
  `logged in` and the user name. It never prints a token. `harness-hooks status` reports the user and the minutes left, and
  `harness-hooks logout` deletes the refresh token and stops the agent. The bootstrap runs the first login itself, with no helper.
- **Agent** (`harness-hooks agent`, in the foreground; the shim or the binary's `hook` command starts it detached): it holds the access token in memory only. It refreshes
  when the token has under 120 s left, stores whatever refresh token comes back, and exits after `HOOK_AGENT_IDLE_S` (default 28800 s) with
  no request. It listens on `agent.sock` (mode 0600) in a socket directory that must be 0700, owned by the user:
  `$XDG_RUNTIME_DIR/harness-hooks/` when `XDG_RUNTIME_DIR` is set and absolute, else `${TMPDIR:-/tmp}/harness-hooks-<uid>/`. It refuses to start
  if the directory is not ours or not 0700, and it removes a stale socket (under `listen.lock`, only after a failed probe). It loads the stored
  refresh token before it answers, reads the store again before each refresh, and finishes a refresh in flight before it exits.
- **Refresh token storage**: the OS keyring (`secret-tool` with `service harness-hooks` and `issuer <issuer>` on Linux; `security` on macOS)
  when the tool exists and a store and lookup round trip works; otherwise `$CONF/refresh-token`, mode 0600 in a 0700 directory, as JSON
  `{"issuer","client_id","refresh_token"}`. `HOOK_TOKEN_STORE=file|keyring` forces one. On macOS the secret goes to `security -i` on stdin, never argv.
- **Socket protocol** (one newline-delimited JSON request per connection): `token` returns `{"ok":true,"authorization":"Bearer <jwt>","exp"}`
  or `{"ok":false,"reason":"not_logged_in"|"refresh_failed"}`; `status` returns the user and `exp`; `set` takes the tokens from a login;
  `forget` drops the access token, so the next `token` refreshes (the shim sends it after a 401 or 403); `stop` exits the agent (the reply carries its `pid`; callers wait for that process to exit, never for the socket to stop answering, because under socket activation a connect always succeeds and starts the service again; on shutdown the agent stops accepting and lets the requests in flight finish, up to 2 s); `hook` (G13)
  relays one hook: `{"op":"hook","harness","body","headers"}` goes in (one line up to 8 MiB; the other ops keep 64 KiB), the agent posts
  `POST <HOOK_URL>/hook/<harness>` with the fresh token over one kept-alive connection, and `{"ok":true,"status","body"}` or
  `{"ok":false,"reason"}` comes back. Only `x-hook-*` claim headers with a safe value are forwarded. The agent never sends the token to a URL
  that is not https or loopback (`insecure_url`). A hook resets the idle timer.
- **Relay listener** (G13): with `HOOK_RELAY_PORT` set and a regular 0600 key file of this user, the agent also listens on `127.0.0.1:<port>`
  for Claude Code's http hooks. `POST /hook/<harness>` only (other methods 405, other paths 404, no CORS headers); a request is refused with 403
  and no body unless the header `x-harness-hooks-key` equals the key (constant-time compare), `Host` is exactly `127.0.0.1:<port>`, and there is no
  `Origin` header. On Linux the peer's uid is read once per connection from `/proc/net/tcp` and `/proc/net/tcp6`, and a connection from another
  user is closed; other systems rely on the key. The body limit is 8 MiB. Whatever goes wrong upstream, the answer is 200 with the fallback
  (`{}`, or fail-closed when configured), because a non-2xx would show as a hook error in Claude Code; the login notice goes out as `systemMessage`,
  once per session. At most 32 connections stay open (the rest are closed at once), one read of the TCP tables serves the connections of a few ms, and a body must be complete 30 s after its head. Every hook that arrives while the start-up refresh runs waits for it within its own budget: a hook that was queued while the agent booted (the one that activated it) until 110 ms after the agent process started, a hook that arrives once the agent serves 110 ms after its own arrival (both keep the hook's end-to-end time under the 150 ms cold target; `{}` only when the budget ends first). With `HOOK_SHIM_FAIL=closed` such a hook waits for the refresh up to the hook timeout, then is denied. With no port, a bad key file or a port in use, there is no listener and `harness-hooks status` says why. The token never
  reaches the hook file or the harness: the file holds the relay key, which is useless without a process running as the user on that host.
- **Shim order**: `HOOK_HEADERS_HELPER` from the process environment if set (developer install only); else the agent; else a static
  `HOOK_TOKEN` only in the loopback developer setup. With no token the hook answers its fallback and shows one notice per harness session
  (`harness-hooks: not logged in; run 'harness-hooks login'`; `harness-hooks: login unavailable (<reason>)` when a login would not help), then never
  blocks. The token is sent only to an https `HOOK_URL` (or loopback http).
- **Fail open**: the login, the agent and the refresh never block a hook. The access token goes to the gateway as `authorization: Bearer`
  and nowhere else; no token or identity is written to `client.env`, the plugin, the settings or the log.
- **Install**: `install.sh` takes `--issuer <url>` (required) and `--client-id` (default `mcp-gateway`), writes `HOOK_AUTH_ISSUER` and
  `HOOK_AUTH_CLIENT_ID` to `client.env`, and links `~/.local/bin/harness-hooks` (to the compiled binary, or the sh wrapper on the shim path). With `--login-file <f>` it runs
  `harness-hooks login --import <f>` after the swap; the file is the bootstrap's 0600 token response, and the import deletes it. A swap (and a
  rollback) stops a running agent, so the next hook starts the one of the new bundle.
- **Test seams**: `HOOK_AGENT_ENTRY`, `HOOK_AUTH_POLL_SCALE` and `HOOK_KEYRING_TOOL` work only with `HOOK_TEST_SEAMS=1`, from the process environment
  alone (ADR 0007, "Environment").

### OHS leg: policy and usage (no login)

hooks-server calls the projects-mcp OHS for the effective policy (`POST /internal/v1/agent-policy/resolve`) and reports usage
(`POST /internal/v1/agent-usage`) when `HOOK_POLICY_URL` is set. It has no login of its own for this leg (owner decision of 2026-12-18,
"tenancy is the boundary"; ADR 0006, rule 5; it replaced the machine token of plan item G11.10):

- The person logged in at the gateway with their Authentik JWT. The gateway wrote `x-eng-uid`, `x-eng-user`, `x-eng-groups` and
  `x-eng-locale`, and hooks-server forwards that identity on the policy call, with the project, domain and role in the body.
- Both calls name the service with `x-eng-internal-caller: hooks-server`. The usage report sends one batch per person, with that
  person's identity headers, because the OHS stores a record only when its `uid` is the forwarded `x-eng-uid`.
- Neither call carries `authorization` or `x-eng-internal-token`. There is no token source, no `client_credentials`, no scope and no
  static token; a set `HOOK_POLICY_TOKEN` stops the server at start (exit 2).
- The boundary is the network: OHS ingress from the hooks-server pod only, hooks-server ingress from the gateway only.

### Install bundle

Machines without a checkout get the eng hook set from the server. The bundle is built and served in one path, and it is not signed (the gateway authenticates every download); the design and
its rejected options are in [ADR 0006](decisions/0006-the-server-distributes-its-own-clients-and-authentik-authenticates-every-caller.md)
and [plan G11](plans/g11-install-endpoint/plan.md).

- **Build** (`packages/hooks-server/scripts/build-install.ts --out <dir> [--serial N] [--commit SHA] [--platforms <list>|none]`) writes:
  - `install.sh`, `install/helper.mjs` (the install helper for a client without the binary), `shim/run-shim.sh` and `shim/hook-shim.mjs` (one bundled file, the same shim as the library's);
  - `bin/<platform>/harness-hooks.gz` for `linux-x64`, `linux-arm64`, `darwin-arm64` and `darwin-x64` (`--platforms` picks a subset, `none` skips them): the
    multi-call client compiled by `scripts/lib/compile-binary.ts` with the pinned Bun, `bun build --compile --splitting --bytecode --format esm --minify
    --no-compile-autoload-dotenv --no-compile-autoload-bunfig --target bun-<os>-<arch>`, then `gzip -9`. The two darwin files get an ad-hoc code
    signature (`scripts/lib/sign-darwin.ts`, the pinned `rcodesign`; no secret, no notarisation), because Apple Silicon refuses a binary whose signature
    no longer matches its bytes. The four files make the bundle about 184 MB, so the image carries it and the server serves only the client's platform;
  - `bin/harness-hooks` (the sh wrapper of the shim path) and `agent/harness-hooks.mjs` (the agent bundle the wrapper runs);
  - `opencode/harness-hooks.js` (the OpenCode plugin bundle) and `opencode/loader.js` (a fail-open loader that imports `current`'s bundle inside
    `try`, and registers nothing on any error);
  - `codex/hooks.json.tmpl`: the five eng events, each running `sh <STATE>/current/shim/run-shim.sh codex <Event>`, with `@STATE@` as the
    placeholder that `install.sh` fills in. It has the same tool matchers as the Claude plugin (`Agent|Bash` on `PreToolUse`, `Agent` on
    `PostToolUse`), so other tool calls cost nothing. It has no `WorktreeCreate` or `WorktreeRemove`, and it is byte-identical across serials;
  - `claude-marketplace/`: a marketplace entry with a relative source `./harness-hooks`, and the plugin with its `plugin.json` (version
    `<package version>+<serial>`, so every build is new to Claude), `hooks/hooks.json` (exec form, `"command": "sh"`, `"args"` with
    `${CLAUDE_PLUGIN_ROOT}/shim/run-shim.sh`, and `claude`, `<Event>`, 10 s timeout) and a copy of the shim;
  - `manifest.json`: `schema`, `name`, `version`, `serial`, `commit`, `built_at` and `files` (path, sha256, size), sorted by
    path, with a trailing newline. The manifest is not listed in `files`.

  Defaults: serial `$CI_PIPELINE_IID` else `0`; commit `$CI_COMMIT_SHA` else `git rev-parse HEAD`; time from `SOURCE_DATE_EPOCH` else the
  commit time, so two builds of one commit, serial and time are byte-equal. CI sets
  `SOURCE_DATE_EPOCH` from `CI_PIPELINE_CREATED_AT`. The build needs no
  git when `CI_COMMIT_SHA` and `SOURCE_DATE_EPOCH` are set; the CI bun image has none. No zip: plain files, so nothing depends on an execute bit.
- **No signature.** Nothing signs the bundle, and CI has no signing job and no signing key. Images from `main` and from tags carry the same
  bundle. The gateway's Authentik check covers every download, and the sha256 and size in the manifest catch a corrupt one (ADR 0006).
- **Negotiate**: see [Transports and install negotiation](#transports-and-install-negotiation). `manifest.json` stays as it was for G11 clients, and
  gains `platform` on binary entries and `unpacked_sha256` and `unpacked_size` on `.gz` entries.
- **Serve**: with `HOOK_INSTALL_DIR` set (the image bakes the bundle at `/app/install`), hooks-server answers `GET` and `HEAD` on
  `/install/<path>` for the manifest's paths and the manifest. Unset, `/install` answers 404 and nothing else changes. It
  checks every file against the manifest at start; on a mismatch or a missing bundle it logs one error and answers 404 on `/install`, while
  `/hook` keeps working. The binaries are not held in memory: their sha256 is checked once at load, streamed, and they are served from disk. `ETag` is the sha256 (`If-None-Match` gets 304). Every file has `cache-control: private, no-cache`: the paths need the gateway's JWT and
  stay the same across serials, so no shared cache may keep them and every client revalidates. The server reads no credential on this route. Behind the gateway the route is `/hooks/install/`.
- **Check** (`install.sh`, the bootstrap, the refresh and the tests): each file's sha256 and size must match the manifest; the bootstrap checks
  `install.sh` the same way before it runs it. A serial lower than the installed one is refused unless `--allow-downgrade`.
- **Install** (`install.sh`, flags in plan G11.6) detects the platform and harness versions, asks the server for its manifest (below), writes `$STATE/versions/<serial>/`, swaps `$STATE/current` and `$STATE/previous` with
  `ln -s` and `mv -T`, and writes `$CONF/client.env`. The swap is atomic only with `mv -T` (GNU coreutils). Where `mv` has no `-T` (macOS
  without coreutils) the script falls back to `ln -sfn`, which is not atomic: a hook that runs in that gap finds no `current` and answers
  `{}` (fail-open). Every write is a temp file plus a rename. A harness config that differs from what the
  installer would write is printed and left alone. It never writes `~/.claude/settings.json` unless `--claude-config-dir <dir>` names a
  directory, and then only when that file is absent or a regular file without the keys.
  It also renders what depends on the transports and the key, outside the bundle: `$STATE/rendered/claude-marketplace/` (directory 0700, files
  0600; plugin version `<bundle version>-<12 hex of the sha256 of hooks.json>`), `$CODEX_HOME/hooks.json` and the OpenCode files. It makes
  `$CONF/relay.key` once (64 hex characters, 0600, never printed), picks `HOOK_RELAY_PORT` (kept if set, else the first free port from
  `20000 + (uid % 1000) * 8` upward, at most 8 ports, always below the Linux ephemeral range) and records the query it sent in `$STATE/negotiated`. A Claude settings entry that is exactly what a pre-G13
  install wrote (`$STATE/current/claude-marketplace`) moves to the rendered marketplace; any other `harness-hooks` entry is left alone and the block is printed.
- **Client config** (`$CONF/client.env`, `${XDG_CONFIG_HOME:-$HOME/.config}/harness-hooks/`, override `HOOK_CLIENT_ENV`): lines `KEY=value`,
  never sourced and never shell-expanded. The keys read are `HOOK_URL`, `HOOK_AUTH_ISSUER`, `HOOK_AUTH_CLIENT_ID`, `HOOK_AUTH_SCOPE`,
  `HOOK_SHIM_ENV_HEADERS`, `HOOK_SHIM_TIMEOUT_MS`, `HOOK_PLUGIN_TIMEOUT_MS`, `HOOK_RUNTIME` (shim path), and `HOOK_BIN` and `HOOK_RELAY_PORT` (binary path). A file that is a symlink, not owned by the
  user, or writable by a group or others (or in such a directory) is ignored. The process environment wins over the file. There is no token
  key and no identity key; `HOOK_HEADERS_HELPER` is ignored in the file ([Agent and login](#agent-and-login)).
- **Client version**: `clientVersion()` in `packages/hooks/src/env.ts` returns the build-time `__HARNESS_HOOKS_VERSION__` (`<version>+<serial>`),
  else `<package version>+dev`. The shim and the plugin send it as `x-hook-client: harness-hooks/<clientVersion()>`. The server logs
  `client_version` and `client_skew` (true when the major or minor differs from the server's package version), both allowlisted.
- **Entry points.** On the binary path the harness runs `$STATE/current/bin/harness-hooks hook <harness> <Event>` (`HOOK_BIN` records it), or posts to the
  loopback relay. On the shim path: `run-shim.sh <harness> <Event>` reads `HOOK_RUNTIME` (environment first, then `client.env`, parsed with `sed` and
  a read loop), then `exec`s `"$HOOK_RUNTIME" <dir>/hook-shim.mjs --harness <harness>`. With no usable runtime it prints `{}`, touches
  `$STATE/no-runtime` and exits 0; `--check` reports that marker. `install.sh` records the runtime's absolute path when it runs, because a
  harness's `PATH` may not have it.
- **Refresh**: `install.sh --refresh` detects the harness versions again and asks the server again, so a new Claude Code, Codex or OpenCode version or a
  new matrix changes the transports and the files, and a changed query or a new serial applies. The automatic trigger is `SessionStart`: `harness-hooks hook <harness> SessionStart` (the binary, after its answer) or `run-shim.sh` on the shim path, and the OpenCode plugin on `setup`. The trigger starts `sh "$STATE/current/install.sh" --refresh
  --apply --quiet` when `$STATE/refresh.stamp` is missing or older than 24 h (`HOOK_REFRESH_INTERVAL_S` overrides the 86400 s) and
  `$STATE/refresh.attempt` is missing or older than 15 min (`HOOK_REFRESH_RETRY_S`, 900 s). The trigger touches only `refresh.attempt`;
  `install.sh --refresh` touches `refresh.stamp` once the server answered the manifest request, so a server that is down is tried again
  within minutes (and not at every session), and one that answered holds the day. `--refresh` and `--check` read `HOOK_RUNTIME` only from
  a `client.env` that passes the same safety rules as the clients (not a symlink, owned by the user, not writable by others, in a directory
  not writable by others); otherwise it is ignored and `PATH` decides. The refresh runs detached (`setsid` if present, else `nohup`, stdio on `/dev/null`), takes the install lock and gives up if
  it is held. It uses the same checks as the install and leaves `current` unchanged on any failure. For Claude, after a swap it runs
  `claude plugin update harness-hooks@harness-hooks` when `claude` is on `PATH`.
- **Trust**: the gateway's JWT check is the only authentication, and it covers every download. The manifest and the files come from the
  same server, so a compromised server, repository or CI can serve any client; the checksums only catch a corrupt download (ADR 0006,
  threat boundary).

### Upgrade from the first release

The first release refreshes itself (a `SessionStart` command hook runs `install.sh --refresh --apply --quiet` when `refresh.stamp` is a day old) and meets a server that serves this bundle. The server answers its plain `manifest.json` without the `bin/<platform>/` files (it has no use for them), so it lands on a coherent install of the new bundle on its own wiring; its next refresh runs the new `install.sh`, which negotiates, installs the binary and moves Codex and Claude together. The new installer gets its token from the first release's login agent (starting that agent when none runs, and stopping it again) when no helper is installed yet. Limits: the first release's Codex hooks file is recognised through the template of the bundle that was installed before it (`previous`); if two upgrades run in a row before that file was rewritten (Codex absent at the first one), the file is no longer recognised, stays as "other content" and is left by `--uninstall`; remove its harness-hooks entries by hand. A relative `XDG_STATE_HOME` is ignored by the installer and the agent.

Sessions that started before the refresh keep the hook commands they loaded: the first release's `run-shim.sh` (Claude's cached plugin copy, Codex's `hooks.json` read at start). The new installer keeps `shim/run-shim.sh`, `shim/hook-shim.mjs` (the client sends `shim=keep` while `shim/run-shim.sh` is installed) and the `HOOK_RUNTIME` line of `client.env` until `--uninstall`, so those sessions still get real answers, and a closed client still gets the refusal (`run-shim.sh` refuses when no runtime is found). The first release's own shim reads `HOOK_SHIM_FAIL` from the environment only, so a cached Claude copy closes only when the harness's environment says so. Limits: the first release's shim starts the agent with `sh bin/harness-hooks agent`, which cannot run the compiled binary; on a machine without a user manager (no socket unit starts the agent) an old session gets "login unavailable" after the agent has exited, until that session restarts. A Claude wired by hand (settings this script did not write) stays on the first release's marketplace path, which keeps working; the refresh writes `$STATE/claude-notice` and a warning that name the command, and `--check` prints it. Whether `claude plugin update` makes Claude re-read a marketplace whose path changed, without a restart, is UNMEASURED (the tests stub `claude`).

### Transports and install negotiation

A hook is slow when the client starts a runtime and a TLS connection for every call (about 61-64 ms per hook through the shim, measured). G13 moves the
work into one long-lived agent and one compiled client (study `docs/research/studies/2026-12-18-hook-client-latency/`; plan and contract in
[`docs/plans/g13-fast-hook-client/`](plans/g13-fast-hook-client/plan.md)).

**The matrix** (`packages/hooks/src/capabilities/matrix.ts`, exported as `MATRIX` and `choose`) is the one place for harness facts. A row is one harness, a set of
events and a transport, with its minimum and checked version, its doc source and access date, how the token gets in, what the harness does on failure and the
measured or derived latency. `choose` takes the platform and the harness versions and, per event, returns the first row (in order of preference) whose version fits and whose
transport is possible: `http` and `aot` need a binary for the platform, `http` also needs the client to report a systemd user manager (`manager=systemd` in the
query, detected by `install.sh`), `shim` always works, `plugin` is OpenCode's. Claude Code does not authenticate an http hook's server, so the key header may
go only to a port that the user's own socket unit holds; macOS and a Linux client without a user manager get `aot` (`claude-tools-aot`) for the tool events.

| Harness | Events | Transport | Failure |
| --- | --- | --- | --- |
| Claude Code (2.1.353 checked) | `SubagentStart`, `PreToolUse`, `PostToolUse`, `SubagentStop` | `http` to the agent's loopback listener, `timeout` 5 (only with a systemd user manager) | non-blocking, fails open |
| Claude Code | the same four events without a user manager | `aot`, as `SessionStart` | exit 0 with `{}` |
| Claude Code | `SessionStart` | `aot`: `harness-hooks hook claude SessionStart` (exec form, no shell) | exit 0 with `{}` |
| Codex (0.177.4 checked) | every eng event | `aot` | exit 0 with `{}` |
| OpenCode (1.18.30 checked) | plugin hooks | `plugin`, in process, unchanged | the plugin returns null |
| every harness | every event | `shim`: the last resort for an unknown platform or a version older than the rows | `{}`, or fail-closed with `HOOK_SHIM_FAIL=closed` |

**Who may hold the relay port.** `install.sh` renders an `http` hook only with proof, and before anything is rendered: the relay socket unit is active and the owner of the port in
`/proc/net/tcp` and `tcp6` is exactly this user (`none`, another user, an empty answer are no proof; the tool events then get the binary, whatever the server answered). A client that
fails closed (`HOOK_SHIM_FAIL=closed`) never gets an `http` hook: Claude Code does not block on a refused or rejected `http` hook. At every Claude `SessionStart` the binary reads the same
tables (started with the hook, awaited after it). Another user's listener: one notice (restart the open Claude sessions, they hold the old key), the relay key is replaced, the state
`$XDG_STATE_HOME/harness-hooks/relay-untrusted` (`other <epoch>`) is written and the refresh renders the binary for the tool events. No listener: the first sighting only records the time and
starts the relay socket unit once; a sighting 10 minutes later (or the next refresh) that still finds none writes `none-persistent` and shows a notice. The state never removes the units; a good
proof removes it, `--uninstall` removes it, and it expires after 24 h.
**The gaps that remain:** (1) the socket unit is down (a logout without linger, or before the user manager starts) while a Claude session of the same user still posts to the port; (2) between
a `none` sighting and the switch (at least 10 minutes, or the next refresh) the port has no listener while an `http` hook with the key is still registered, so another user can bind it and read
the key and the payloads of those hooks. A same-uid process is not detected at all (it can read the key file anyway).

**The route.** `GET /install/manifest?os=<linux|darwin>&arch=<x64|arm64>&manager=<systemd|none>&claude=<v>&codex=<v>&opencode=<v>` (JSON, `schema: 2`) and `GET /install/manifest.txt?...`
(the same query; one record per line, which `install.sh` parses with `case` patterns, so it needs no JSON parser). A harness that is absent is left out. A version
must match `^[0-9]+(\.[0-9]+){0,3}([-+][0-9A-Za-z.]+)?$` and be at most 40 characters, and a repeated or bad value gives 400. An unknown OS or CPU, or a bundle built
without that platform's binary, gives `platform: null` (`platform none`): the shim for everything. The answer holds the platform, a sha256 of the matrix rows used, a
transport and row id per harness and event, and only the files this client needs (the platform's binary, or without one the install helper and the agent bundle;
the shim files only when an event uses the shim; the plugin, template and Codex files only for a harness that is present), each with sha256 and size, and for a `.gz` the
sha256 and size after unpacking. It has the same authentication and cache rules as the rest of `/install`. The code is `packages/hooks/src/endpoint/negotiate.ts`.

**Server-Timing.** Every hook answer carries `Server-Timing: total;dur=<ms, 2 decimals>`, and `policy;desc="hit"|"miss";dur=<ms>` when the policy middleware looked
up a policy for the request (`packages/hooks/src/endpoint/timing.ts`). The server itself is unchanged: it adds about 0.2 ms to a request.

**The compiled client** (`packages/hooks/clients/bin/main.ts`) has these commands: `hook <harness> [<Event>]` (stdin payload, stdout answer, always exit 0), `agent`, `login`,
`logout`, `status` (as in G12; `status` adds the relay line), `install-helper <cmd>` (the JSON work `install.sh` needs, which replaces `helper.mjs`) and `version`. The `hook`
path uses Bun-native I/O only (`Bun.stdin.text()`, `Bun.write(Bun.stdout)`, `Bun.connect({ unix })`) and loads everything else with `import()` when another command
runs; a `process.stdout`, `node:net` or `zod` import on that path costs 15-20 ms. If the agent is down, `hook` starts `<self> agent` detached under the start lock and
retries until the deadline minus a direct budget (at most 1500 ms, at most half the timeout); with no agent by then it makes one direct call in process with the stored login.
The client sends the claim headers from `ENG_PROJECT` and `ENG_AGENT_ROLE` (`HOOK_SHIM_ENV_HEADERS`). It never holds the token in argv or its environment.

## Unresolved (kept, with what would settle each)

| Unresolved | Settles it |
| --- | --- |
| Whether Claude Code calls `WorktreeRemove` on an interactive exit (a `claude -p` `ExitWorktree` call used its git fallback instead, ADR 0005) | An interactive worktree session exited with "remove" |
| Claude `from_model` null on Pre/PostModelSwitch | A capture of a model switch with no previous model |
| Codex spawn: can a model be requested, under which key | Capture with a prompt that names a subagent model |
| Codex merge order with several hooks; whether `hookEventName` is mandatory in output (the late-hook timeout is settled: fails open) | A run with two hooks; a run that answers context without it |
| Codex `SubagentStop` block on a real run (encoded from the pinned schema); Claude Code contract v1 shapes on a real run (encoded from the docs) | A live Codex run with a subagent; a `claude -p` run against the server with a deny layer |
| OpenCode `permission.evaluate` effects (deny/ask); a reply field for it | Not needed while the pre-tool deny refuses the call |
| How consumers embed the packages; the split itself is done (ADR 0002, phase 2) | See ADR 0001 |
| OpenCode root `session.created`, compaction hook and events, `deny`/`ask` effects, failed tool status | See Unresolved |
