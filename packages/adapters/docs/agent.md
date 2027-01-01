# The agent facet

Use `runtime.agent(word, options)` for programmatic agent turns. It returns a `Result<Agent, RunFailure>`. A successful agent starts runs with `start(start)` and each run yields events and one settled result. Asking for `engine: "cli"` on this API returns `unsupported` with `why: "agent-runs-use-the-sdk-engine"`.

For an interactive terminal with a user's installed CLI and local profile, use [`interactiveArgv`](../README.md#interactive-terminal-sessions). For a one-shot invocation with explicit credentials and policy, use [the headless runtime](../README.md#quick-start). The agent API and interactive launches have different execution requirements.

Antigravity exposes an agent engine using `agy` with stream JSON input and output. Its driver also supplies a separate headless CLI engine. The built-in Codex driver supports the headless and interactive paths. An agent run for Codex requires a supplied agent engine.

The built-in SDK engines are Claude's, OpenCode's and Antigravity's. Claude runs through `@anthropic-ai/claude-agent-sdk` at exactly 0.3.358. The SDK is an optional peer
dependency. Consumers starting Claude Agent SDK runs add it with
`bun add --exact @anthropic-ai/claude-agent-sdk@0.3.358` or `npm install --save-exact @anthropic-ai/claude-agent-sdk@0.3.358`. The package
loads it with a dynamic import inside the first `start`, so importing the package, or using the one-shot `headless` facet, never loads it.
When it cannot be loaded, the run ends `unavailable` with reason `spawn-failed` and a message that names the package and the version to
add. For any other
harness `runtime.agent` returns `unsupported` unless the consumer injects an engine with `createRuntime({ agentEngines })`.

Runnable examples: [`examples/agent/`](../examples/agent) holds `quickstart.ts` (the README program), `ask.ts` (a hook pipeline), `bearer-and-cancel.ts` and `test-with-fakes.ts`. The shape of every type is in the declarations that the `runtime` subpath ships.

## Options

`AgentOptions` is checked once, in `runtime.agent`. A bad field fails there, with `invalid-config` and the name of the field, before any run.

| Field | Meaning |
| --- | --- |
| `credential` | `{ mode: "api-key", key, baseUrl }`. One injected key (a `secret(...)`) and a mandatory base URL. A missing base URL is `invalid-config` on `credential.baseUrl` |
| `dirs` | `{ cwd, home, configDir, tmpDir }`. Absolute paths that exist and are writable. The library creates none of them and removes none of them |
| `tools` | a `ToolPolicy`. `mcp` must be a list of endpoints (`[]` for none); `"harness-default"` is refused because the child must not discover servers on its own |
| `env` | `{ kind: "closed", set, quiet? }`. The child environment is built only from `set`, the credential, the bearer slots below, `HOME` (`dirs.home`) and `TMPDIR` (`dirs.tmpDir`). Nothing is read from the ambient environment |
| `binary` | `{ path, runtime }`, or `null` fields to detect the launcher once. Optional |
| `timeoutMs`, `idleTimeoutMs` | positive integers. The first limits the whole run; the second limits the time between events. Either ends the run with `timeout` |
| `signal` | an `AbortSignal`. Aborting it ends the run with `aborted` |

The Claude child runs with no settings sources (user, project and local settings and `CLAUDE.md` are not loaded), `tools: []` when the
policy turns built-in tools off, and strict MCP config, so only the endpoints in `tools.mcp` exist. `limits.mcpOutputTokens` caps MCP tool output for Claude.
The endpoints reach the child over stdin (`mcpServersDelivery: "initialize"`), so they are not on its command line. A Claude Code
older than 2.1.326 cannot read them and the run fails at startup; this matters only with `binary.path`.

## Starting a run

`agent.start(start)` returns an `AgentRun` at once; it never throws and never returns a promise.

| `AgentStart` field | Meaning |
| --- | --- |
| `instructions`, `prompt` | the system prompt and the user prompt |
| `maxTurns` | required positive integer. There is no library default |
| `model`, `effort` | optional |
| `outputSchema` | a JSON schema object. The structured result arrives as an `output` event and in `AgentOutput.output` |
| `resume` | `{ sessionId, checkpoint?, recoveryPrompt? }`. See Resume |
| `hooks` | `{ pipeline }`, a `harness-hooks` `Pipeline`. See Hooks |
| `store` | a `TranscriptStore` the run mirrors its transcript to. See Store |
| `limits` | optional. `mcpOutputTokens` caps MCP tool output; `maxBudgetUsd`, a positive number, ends the run as `budget-reached` once the program's own estimate of the cost passes it. The estimate is checked between model calls, so a run can pass it by one answer |
| `harnessOptions` | optional. What only this harness can do, read by the schema of its driver. See Special options |

A run yields `AgentEvent` values:

| Event | Fields | Emitted when |
| --- | --- | --- |
| `started` | `engine` (`"sdk"`) | the engine begins; first event of a run |
| `session` | `id`, `checkpoint` | the vendor session id is known, and again when the checkpoint moves. `checkpoint` is the uuid of the last assistant message, or `null` |
| `turn` | `n` | a model message begins; `n` counts from 1 |
| `text-delta` | `block`, `text` | the model wrote a part of a text. See Live text and the end of a call |
| `text` | `text` | the model produced text; secrets are redacted |
| `usage` | `turn`, `model`, `input`, `cacheWrite`, `cacheRead`, `output` | the raw token counts of one model message. See Usage |
| `tool` | `id`, `name`, `class`, `target`, `server` | the model called a tool. `target` is the file path, notebook path, path or pattern argument, or `null`. See Tool names |
| `tool-end` | `id`, `outcome` | the call of the `tool` event with this `id` ended: `done`, `failed` or `refused`. See Live text and the end of a call |
| `refused` | `id`, `tool`, `source`, `reason`, `text`, `server` | a hook denied the tool (`source: "hook"`; after the tool ran this undoes nothing), or the model called a tool absent from the child's tool list (`source: "unknown-tool"`). `tool` is named as in Tool names |
| `output` | `value` | the structured result of a run that asked for an `outputSchema` |
| `recovered` | `reason` (`"session-not-found"`) | a resume missed and the run starts again as a fresh session with the `recoveryPrompt`. See Resume and recovery |
| `unrecognised` | `payload` | the SDK sent a message the decoder does not know; the payload is redacted |
| `finished` | `result`, `tree` | the run ended; last and unique. `result` is the `Result<AgentOutput, RunFailure>`; `tree` is `"gone"` or `"unconfirmed"`. See Cancel |

A `compacted` event, with no fields, says that the harness compacted the session. Exactly one `finished` event is emitted and it is the last
event. `run.settled` is a promise that never rejects; it resolves to the same `Result<AgentOutput, RunFailure>` the `finished` event carries,
after that event is emitted. It carries no `tree`; read that from the `finished` event.

```ts
for await (const event of run.events) {
  if (event.kind === "refused") console.error(event.tool, event.reason);
}
const result = await run.settled;
```

### Live text and the end of a call

`text-delta` and `tool-end` come from agent runs only. A harness says in the capability cells of the same names whether its engine gives
them; the one-shot runs of the command line engines give neither. The `text` event stays as it is: a consumer that wants no live text ignores
`text-delta`, and one that shows live text works with every harness, because the whole text always comes.

- `text-delta` is the text of the main agent as the model writes it, never a thought and never the text of a helper. `block` counts the texts
  of the run from 1. The events of one block follow each other, and no other block comes between them.
- A `text` event ends its block, and the `text` of the block's `text-delta` events, joined, is exactly the text of that event.
- A higher `block` without a `text` event in between means that the block before it was given up (the model call was tried again): drop what you
  showed of it. A run that is cancelled or fails can also end with a block that has no `text` event.
- Secrets are replaced as in every event, also a secret that is split over two parts: an end that may be the start of a secret waits for the
  next part.
- A `text-delta` can come before the `turn` event of its message. Each one restarts `idleTimeoutMs`.
- Every `tool` event gets exactly one `tool-end`, after it and before `finished`. Ends come in the order in which the calls end.
- `refused` means that the call never ran: a hook, a permission rule or a tool that does not exist. Its `refused` event, where there is one, comes
  before the `tool-end`. `failed` means that the tool answered with an error, or that the run ended, by a cancel too, before the end of the call was heard.
- A hook that denies after the tool ran (`post-tool`, `post-tool-failure`) also gives a `refused` event, but it undoes nothing: the call ends as
  `done` or `failed`. The `outcome` says whether the call ran, not the `refused` event.

```ts
for await (const event of run.events) {
  if (event.kind === "text-delta") show(event.block, event.text);
  if (event.kind === "text") settle(event.text);
  if (event.kind === "tool-end") mark(event.id, event.outcome);
}
```

## Usage

A `usage` event is the raw token count of one model message: `turn`, `model`, `input`, `cacheWrite`, `cacheRead`, `output`.
`AgentOutput.usage` lists them. The library computes no cost for an agent run; prices are the consumer's. `AgentOutput.turns` is the
vendor's turn count and can differ from the number of usage entries. Output tokens are the cumulative count from the message stream, not the count at message start.

A usage event is emitted when the next message starts, or at the end of the run, so it can arrive after the text of its own message. An early end still reports the usage of completed messages.

## Cancel

`run.cancel()` aborts the run and returns a promise that settles only after the run has ended: the `finished` event is emitted (with a
`cancelled` failure) and the engine has finished its wait on the child process tree. The promise never rejects, and a second call resolves
too. A cancel after the run finished changes nothing. A result produced before the cancel is kept.

What is guaranteed, on the Claude engine, measured on the runtime clock the runtime was created with:

- `cancel()` always resolves. After the abort the engine waits at most 2.5 s for the SDK stream to end. If it has not ended, the engine
  sends `SIGKILL` to the child's process group and stops reading the stream.
- Closing the stream is given at most 6 s. Then the engine polls the process group for at most 6 s, sending `SIGKILL` once if the group is
  still alive 2.5 s into the poll. In the worst case `cancel()` resolves about 14.5 s after the abort.
- The `finished` event carries `tree`. `"gone"` means the process group had no live process when the engine stopped polling. `"unconfirmed"`
  means the engine gave up first, or the platform has no process groups (Windows): the run settled, but a process of the tree may remain.
  `tree` is on the `finished` event of every run, not only a cancelled one.
- Not guaranteed: a descendant that left the process group (for example by starting a new session) is not seen, and `"gone"` says nothing
  about it.

In the measured runs the stream ended about 2.0 s after `abort()` with every descendant gone by 2.4 s. A consumer that needs a shorter
deadline races `cancel()` against a timer.

## Hooks

Hooks are the consumer's: it passes a [`harness-hooks`](https://github.com/stateforge-labs/harness-kit/blob/main/packages/hooks/README.md) `Pipeline` in `start.hooks.pipeline`.

- Under the Claude SDK the engine registers SDK hook callbacks that call `handle(adapter, payload, pipeline)` in the same process and return
  the encoded body. The library builds no layer and opens no port. A deny from the pipeline also becomes a `refused` event with
  `source: "hook"` and the bare tool name.
- The SDK never fires `SessionStart`. Context a pipeline would give at session start is delivered with the first `UserPromptSubmit`.
- A broken hook refuses. The engine calls `handle` with `strict` (see `harness-hooks`), so a `PreToolUse` or `PermissionRequest` with no
  sound answer is denied: the pipeline threw, the call names no tool, or a layer given no `onFault` of its own failed or answered with no
  reply object. A layer set to `onFault: "skip"` is still skipped. When there is no answer to give at all for one of these two events (the
  event was not decoded, or nothing could be encoded) the callback throws. The matchers of `PreToolUse`, `PermissionRequest` and
  `UserPromptSubmit` carry `onFailure: "block"`, so the SDK blocks the action of a callback that throws. A refused tool call emits a
  `refused` event with `source: "hook"` and `reason: "hook-broken"`, without the text of the error.
- The SDK cannot block on `Stop`: a broken check lets the agent end. A run whose last `Stop` check broke, or was still open when the run
  ended, therefore ends with the failure `hook-broken` (`point: "stop"`) and never `ok`. A later `Stop` check that is answered makes the run
  fine again. A cancel, a timeout and a store failure keep their own kind, and a result that already was a failure keeps its kind.
- The pipeline must come from a `harness-hooks` version that can report layer faults (the one this package pins). An older one is refused
  before anything starts: `invalid-config` on `hooks`.

Not covered:

- `SubagentStop`: a broken check there changes nothing.
- A layer that runs its own inner `Pipeline`: the faults inside it are skipped, and the run does not see them.
- A broken `UserPromptSubmit` layer that was given no `onFault`: it is skipped and the prompt goes on.

`agent.hooks` is a table, per hook point (`pre-tool`, `post-tool`, `stop`, `session-start`, `prompt-submit`), of the support state for the
harness under its SDK: `supported`, `emulated` (with how), `unmeasured` or `unsupported`. For Claude, `session-start` is `emulated`. For Codex it is
`unmeasured` at every point, and for OpenCode `supported` at every point. A driver that says nothing about hooks has every point `unsupported`, and a run with hooks is
refused before it starts.

## Tool names

A tool of a server in `tools.mcp` is named without the server: the pipeline sees `tool.name` `search` and `tool.server` `docs`, not the raw
`mcp__docs__search`, and `tool` and `refused` events carry the same name and a `server` member. `tool.input` holds the arguments. A tool of no
given server keeps its name, `server` is `null` in the pipeline and absent in events. `toolAllowlist` lets a text or pattern entry fit only
a tool of no server, and takes `{ server, tool }` for a server's tool. A layer of your own that decides by name alone sees a server tool
that is called `Read` as `Read`: test `tool.server` too. `ctx.raw` is the payload as the program sent it, with the raw names.

The program writes every other character of a server or tool name as `_`, so two servers can end up with one prefix. A run is refused with
`invalid-config` (field `tools.mcp`) before anything starts when the prefix of a server equals the prefix of another or is the start of it
(`a b` and `a.b`, `a` and `a__b`, one name twice), and when two entries of one `allow` list are one word (`a.b` and `a b`). The command
line engine writes its allow and deny lists with the same words, refuses the same runs, and refuses a listed tool it would deny that is
one word with an allowed one.

The tool with which a run with an `outputSchema` hands in its answer is answered by the library. The pipeline is not called for it and no
`tool` or `refused` event names it; the answer arrives as the `output` event. A tool of a server that happens to have the same name is an
ordinary tool.

## The bearer rule

An MCP endpoint takes a bearer as a `secret(...)`:

```ts
tools: { builtins: "off", mcp: [{ name: "docs", url, bearer: secret(token), allow: ["search"] }], settings: "none" }
```

The library never writes the token into the SDK options. It puts it in the child environment as `AGENT_MCP_BEARER_<index>` and writes the
header value as `Bearer ${AGENT_MCP_BEARER_<index>}`, which the child expands itself. A literal token in the header would be part of the
child's argument list: that was measured in 113 of 120 samples of the child's command line, and with the reference form it was in none.
The token stays readable to the same user from the child's environment.

An endpoint with `allow: [...]` only exposes those tools; the others are denied by permission without a hook. That denial produces no
`refused` event. The allow list is enforced only with `builtins: "off"`: an endpoint with a non-empty `allow` combined with any other `builtins`
value is refused by `runtime.agent(...)` as `invalid-config` on `tools.builtins`, before anything starts.

## Resume and recovery

`resume: { sessionId, checkpoint? }` continues a session; with a `checkpoint` (the value of an earlier `session` event) the run resumes at
that message. A session that is gone ends with `session-not-found`. When `recoveryPrompt` is set, the facet instead emits one `recovered`
event and runs once more as a fresh session with that prompt, and it does so at most once. A resume miss before any model message costs no
model call.

## Store

`start.store` is a `TranscriptStore`: `append(key, entries)`, `load(key)` and `listSubkeys(key)`. The key is a `StoreKey` object, `{ projectKey, sessionId, subpath? }`, so a store never splits a joined string; `subpath` is set for a subagent transcript, and `listSubkeys` returns the subpaths below the key, relative to it. The run
mirrors its transcript through `append`, and a resume loads the session from `load`, so a session can resume where the local transcript file
does not exist. A rejection of `append` ends the run with `store-failed`, after the SDK has retried (measured: about 2.2 s). With a store,
the run keeps a transcript; without one, an agent run leaves no transcript file in the config directory.

A store has to append the entries of a call, keep their order, and give them back from `load`. Nothing else is asked of it: it may drop an entry
whose `uuid` it already holds, and may parse the JSON and write it again. `agentContract` runs a session into a store that only appends.

## Failures

| Kind | When |
| --- | --- |
| `invalid-config` | a field of the options or the start is bad, or the bearer has no value in the child environment |
| `unsupported` | the CLI engine was asked for, or the harness cannot do a required cell; read `capability` and `why` |
| `credential`, `credential-unsupported` | the credential is missing a field or is not an `api-key` |
| `cancelled` | `run.cancel()` was called |
| `aborted` | `options.signal` or the runtime's shutdown aborted the run |
| `timeout` | `timeoutMs` or `idleTimeoutMs` passed |
| `max-turns` | the run reached `maxTurns` without ending |
| `no-output` | the run ended without a result, or without the structured output that was asked for |
| `store-failed` | the store rejected an append |
| `hook-broken` | the last `Stop` hook check broke; `point` is `"stop"`. See Hooks |
| `session-not-found` | the resumed session does not exist and no `recoveryPrompt` was given |
| `no-credit` | the model account has no credit: the program's `billing_error`, or HTTP 402 |
| `limit-reached` | the model account reached a limit: `rate_limit`, HTTP 429, or a rejecting `rate_limit_event`. `opensAt` is the ISO time it opens again when the maker said so (only a plan account does), else `null` |
| `overloaded` | the model API is overloaded: `overloaded`, or HTTP 529 |
| `budget-reached` | the program stopped at its spending budget |
| `auth-rejected`, `exit`, `unparsable`, `unavailable` | the engine or the child failed; `stderrTail` is redacted |

These kinds say what the maker's program says. A proxy between the program and the model API can use the same statuses for its own limits;
the library reads no word of any proxy, so a consumer that has one names those ends itself.

No secret (the key, a bearer, a `secret(...)` value in `env.set`) reaches an event or a failure: they are redacted
before they leave the run.

## Testing without a model

`@stateforge-labs/harness-adapters/testing` has what a consumer needs to test its whole agent path with no model and no binary:

- `fakeAgentEngine(harness, scripts)` replays scripted events and results and records every input it was given. A script can delay each event
  (`delayMs`) and hold the end of a cancelled run open (`settleDelayMs`).
- `fakeClaudeQuery(messages, behaviour)` with `claudeMessages` feeds the real Claude engine scripted SDK messages, so the hook callbacks, the
  bearer slots and the event decoding run for real.
- `fakeTranscriptStore()` is an in-memory store; `scriptedMessagesApi()` is a local Messages API for runs that go through a real child.
- `agentContract(subject)` runs the checks every agent engine must pass against a runtime of the consumer's wiring: one terminal event and it
  is last; `settled` never rejects and equals the terminal result; a cancel resolves only after the terminal event and ends as `cancelled`;
  `maxTurns` is required; a CLI agent run is refused before anything starts; no secret reaches an event, even when the engine echoes it; the child environment is closed;
  a deny becomes a `refused` event; a broken hook does what the driver states; usage is raw per message and carries no price; session events carry id and checkpoint; a session written to a store that only appends is taken up again, whole and at a checkpoint; a resume miss
  recovers only with a recovery prompt; the `text-delta` events of a block, joined, are its text; every `tool` event has exactly one `tool-end`.

  The live text check wires the subject's `pieces` scenario: an engine that writes one text in the pieces the suite hands it, a secret split over
  two of them, and then the whole text. The check of the ends wires `calls`: one call that goes well, then one that fails. A harness whose cell
  `text-delta` or `tool-end` says that it does not give them needs no such scenario. The suite looks at the ends of every run it makes, the cancelled one too.

  The cancel check runs `cancel()` and looks for the terminal event the moment it resolves, with no wait. The `cancel` scenario of the
  subject must therefore wire an engine whose end takes time after the abort (with `fakeAgentEngine`, a script with `settleDelayMs`), so that a
  `cancel()` that resolves before the terminal event is caught.

  The broken-hook check reads the subject's `driver` (its facts). For every point the driver states in `agentFacts.brokenHooks` the subject
  wires a run in `broken`: `beforeTool` asks about one tool call and says with `reached()` how often it went on, `stop` runs a stop check. The
  suite gives each run a pipeline whose layer throws. The first must report a `refused` event with `reason: "hook-broken"` and `reached()`
  must be 0; the second must end as `hook-broken`. A driver that states nothing needs no scenario.

  The secret check is not passive. The subject's `echo` scenario wires an engine that repeats every value the suite hands it, once in a
  `text` event and once as the target of a `tool` event, and the check fails unless the library's `[redacted]` marker replaced the values in
  both and no value appears anywhere in the run. A facet whose redaction is removed fails it. A subject without an `echo` scenario fails the
  check and says so.

## Special options

`AgentStart.harnessOptions` carries what only one harness can do. Each driver reads it with its own strict schema, before anything starts: a
member it does not know, a value out of range, or any option for a driver that takes none is `invalid-config`, and `field` is
`harnessOptions.<path>`. An option never carries an address, a key, tools, hooks or settings; the driver contract refuses a schema that could.

Claude takes one, and it is optional. The type is `ClaudeHarnessOptions`.

| Member | Value | What it does |
| --- | --- | --- |
| `compact_at_tokens` | integer, at least 100000 | the context size at which the program compacts (its setting `autoCompactWindow`) |

The program silently ignores a compaction window below 100000, so the schema refuses it (measured with Claude Code 2.1.358 and the SDK
0.3.345 against a local stand-in for the model API).

Two further switches of the SDK were measured there and are not offered. A `thinking: "off"` still went out as adaptive thinking for
`claude-opus-5-6`, `claude-opus-5-5` and `claude-sonnet-5-6` (it took effect for `claude-haiku-4-5-20251001` and `claude-opus-4-6`), and the
task budget is alpha: the program adds the beta name `task-budgets-2026-03-13`, which a proxy has to let through, and the smallest number the
model API takes is not known.

## The declaration

`@stateforge-labs/harness-adapters/declaration` says what each built-in harness with an agent engine can do, as plain data. Importing it loads
no maker's package, starts no process and loads no engine, so a build step or a server can read it without the program.

| Export | Returns |
| --- | --- |
| `harnessDeclarations()` | every declaration. Today Claude and OpenCode |
| `declarationOf(word)` | the declaration with this word or alias, or `null` |
| `declarationDigest()` | the sha256, in hex, of `harnessDeclarations()` as JSON with sorted member names and no white space. Two builds that differ in any fact have different digests |

A declaration has `version` (of this shape, now `1`), `harness` (`word`, `also`, and `program`, the pinned version of the maker's package),
`options` (the accepted `effort` values, and whether `max_turns`, `output_schema`, `resume` and `max_budget` are taken), `harness_options` (the JSON Schema of
the special options), `accounts` (`provider` and `kind`, `"key"` or `"plan"`), `protocols`, and `abilities`. A hook point stands in
`abilities.hooks` only when the driver states it in `agentFacts.brokenHooks` and its hook support for that point is usable:
`before_tool: "refuses"` means a broken hook stops the tool call, `stop: "run-fails"` means a run whose stop check broke ends as failed. Member names are `snake_case`, because the object goes over a wire.

An ability, an option or a hook point is there only when its cell is `supported` or `emulated` and, for a driver that pins `program`, carries
the evidence of a measurement. `options.effort` lists the words measured to reach the model call (`agentFacts.effort`); it does not say
that every model takes every word, see [the measured table](#capability-cells-and-what-was-measured).

A `plan` account may be used only by the person who owns it, and only with the unmodified program of its maker. The driver states both as
constants (`agentFacts.planTerms`). The agent facet itself takes only `mode: "api-key"`.

`runtime.agent(word, options)` takes the word or any alias: `claude-agent-sdk` and `claude` are the same harness. Two drivers that answer to one
word make the whole runtime refuse every call with `invalid-config` on `drivers`.

## OpenCode

The engine for OpenCode 2.5.1 is attached to `OPENCODE_DRIVER.run.agent` by default and is also exported from `@stateforge-labs/harness-adapters/opencode/agent`
for custom wiring: `createRuntime({ agentEngines: { opencode: openCodeSdkEngine({ installDir }) } })`. OpenCode is not a dependency of this package: install
`@opencode/sdk` at exactly 2.5.1 (`npm install @opencode/sdk@2.5.1` in a folder of your own) and give that folder as `installDir`; without it the
engine looks in the `node_modules` above this package. It runs in
a Node child (24.15 or later, up to 26) while the MCP client, the bearers and the hooks stay in your process. The start takes about 8
seconds, nearly all of it the import of OpenCode. A run with MCP servers needs the optional peer `@modelcontextprotocol/sdk` (`^1.29.0`),
and reaches servers over HTTP only. A run is refused while `/etc/opencode/opencode.json` or `.jsonc` exists, because OpenCode reads it
whatever a run says.

Every model is given the same fixed limits, whatever the model really holds:

| Limit | Value | What it does |
| --- | --- | --- |
| context | 200000 tokens | OpenCode compacts the conversation by it: when the history comes near this number, one extra model call writes a summary |
| output | 32000 tokens | the most one model answer may have |

A tool result may carry text, PNG, JPEG, GIF, WebP, PDF and plain-text files. A link becomes text (name, address, description) and is never
fetched. Anything else is left out and named at the end of the result; the call stays as good as the server said, so that the model does not
call the tool again. `limits.mcpOutputTokens` cuts the text in your process (four characters for a token), with a note.

Hooks run in your process, in strict mode as with Claude, so nothing of them depends on OpenCode: `pre-tool`, `post-tool`,
`prompt-submit`, `session-start` (before the first prompt) and `stop`. A pre-tool layer that throws or answers nothing sound refuses the
call with `hook-broken` and no server sees it; a broken stop check ends the run as `hook-broken`; an `ask` is a refusal, because nobody can
answer it. As with Claude, a `deny` of the prompt or after a tool is not enforced. What differs from Claude:

| Where | Claude | OpenCode |
| --- | --- | --- |
| context of session start and prompt | a block beside the prompt | the text of the prompt message, before the prompt, after the label `Hook additional context:` |
| context before and after a tool | blocks beside the tool result | further text parts inside the tool result, with the same label |
| a call whose input does not fit the tool schema | the server answers with an error; the pipeline hears `pre-tool` and `post-tool-failure` | OpenCode answers it itself where it can check the schema; the pipeline hears nothing of the call |
| a stop check that says `continue` | its reason comes back as hook feedback | its reason is the next user message |
| the `tool-end` of a call that OpenCode answered itself | the server answers it, so it ends as `failed` at once | `failed`, at the end of the run |

OpenCode also writes updates of its own into a running conversation, about the date, the folders and instruction files such as `AGENTS.md`.
They do not reach the model and are not stored. An agent that needs the date gets it from the instructions.

Turns are model calls: a try of the same message is no new turn, a compaction is none, and what OpenCode sends on its own (after an
answer cut at the output limit) is one. The call after `maxTurns` is never sent and the run ends `max-turns`; a stop check that says
`continue` with no turn left ends it the same way. One model message is tried at most six times, with waits of at most 30 seconds; when the
answer asks for a longer wait the run ends `limit-reached` with `opensAt` (`null` when the wait is beyond any date). A refused key and an empty account keep their names
whatever the wait. A refused key is `auth-rejected`, no credit is `no-credit`, a rate
limit is `limit-reached`, an overloaded API is `overloaded`, and anything else is `exit` with the redacted text.

Usage is raw, one entry for each model message, and `output` includes the thinking tokens. A compaction adds one entry under the current
turn and a `compacted` event. A message that fails in the middle has no usage, because OpenCode reports none.

An `outputSchema` offers the model a tool `StructuredOutput`, the same name as Claude's. Its input is checked in your process with the
validator of `@modelcontextprotocol/sdk` (OpenCode's own check is silently off for some schemas), wrong input goes back to the model as an
error, and a right one ends the run without another call. A run that ends without it is `no-output`. The validator reads draft 07, so a schema
that uses a keyword it would not carry out (`prefixItems`, which zod writes for a tuple, `unevaluatedProperties`, `dependentRequired`,
`minContains` and their like) is refused before the run as `invalid-config`, with the keyword named. There is no limit of tries besides
`maxTurns`, so a call that never fits ends `max-turns`, while the Claude engine can also end `unparsable` after a limit of tries of the
program.

The same scripts were run with Claude Code 2.1.358 and a stand-in model. Besides the table of hooks above:

| Case | Claude | OpenCode |
| --- | --- | --- |
| `max-turns` after one tool call with `maxTurns: 1` | `turns: 2` | `turns: 1`, the calls that were made |
| events of that run | `started`, `session`, `turn`, `tool`, `session`, `usage` | `started`, `session`, `turn`, `tool`, `usage`, and a `session` more for each save of a run with a store |

### Account and declaration

OpenCode runs with an API key of one account, `anthropic`; a plan is not offered. A credential that names no `provider` but carries a
`baseUrl`, which is what an agent run passes, is that account. It has no special options, so a run that sets `harnessOptions` is refused,
and it has no `maxBudgetUsd`.

The cells and all five hook points are measured with the real library (`scripts/measure-opencode.ts`, each case with a control), except
`text-delta` and `tool-end`: the engine gives both, but their cells stay `unmeasured` until the script has run with an installation. Effort
is taken for the models it was measured with, see below. The exported `agentContract` passes over a child in memory.

`compact_at_tokens` is not offered: it was not measured to mean in OpenCode what it means in Claude Code.

### Effort

The word is sent as a variant of the model of the session: `output_config.effort`, with adaptive thinking, which is how OpenCode spells its own
variants of Claude models. A run without a word, or with `harness-default`, sends neither. The words of a model are those Claude Code sends to it
unchanged; OpenCode itself checks no word.

| Model | Words |
| --- | --- |
| `claude-opus-5-6`, `claude-sonnet-5-6` | `low`, `medium`, `high`, `xhigh`, `max` |
| `claude-opus-4-6`, `claude-sonnet-4-6` | `low`, `medium`, `high`, `max` |
| `claude-haiku-4-5-20251001` | none |

A run with a word that the model does not have, or with a word for any other model, ends as `unsupported` before any model call.

### Session store and resume

`store`, `resume` and `checkpoint` mean what they mean with Claude, with these differences:

| Where | OpenCode |
| --- | --- |
| resume without a `store` | `session-not-found`: nothing of a session is kept on disk |
| `checkpoint` of a `session` event | the `uuid` of the entry of the last assistant message in the store, `null` without a store; a checkpoint that names no stored message is `invalid-config` on `resume.checkpoint` |
| the store key | `{ projectKey: "opencode", sessionId }`, no subkeys |
| the entries | each is written once, under a new `uuid` that its JSON repeats: a `message`, or a `head` with the format number and the entries that are the session now, in order. The last head in the order of `load` counts |
| `checkpoint` on resume | the order of the last head that names it ends there, so it stays good after another run went on from an earlier one |
| reading | every entry is checked before any model call; a broken or foreign one, or a head of another format number, ends the run as `store-failed` |
| writing | before each model request and at the end of a turn; after a write that fails no model is called and the run ends `store-failed` |

What is stored holds no key, bearer or instructions (secrets are redacted), no answer body of the model API, and no folder of the run: `cwd`,
`configDir`, `home` and `tmpDir` are replaced by marks and put back as the folders of the run that resumes. A tool result or a prompt that
names one of them comes back with the present folder.

Only finished messages are stored, so a stored session never holds a tool call without its result. Messages that put nothing before the model
(a switch of agent or model, the end of a turn, a compaction that did not finish, an update of OpenCode's own) are left out. A message of any other type that is not stored
ends the run as `store-failed`. What a model sees after a run that did not end well:

- cancelled during a tool call: the call, with an error result that says it was stopped;
- the process died during a tool call: neither the call nor its result, only what was stored before that model request. The tool may have
  run, and the model may call it again.

## Adding a harness

A harness is a driver: one object that satisfies `HarnessDriver`. `fakeHarness()` in the `testing` subpath is a complete small one to copy
from: no hooks, one odd option, its own session entries.

**From your own package**, with no change to this one: build the driver and pass it in, `createRuntime({ drivers: { myword: driver } })`. It
needs:

1. `id`, `profile` and `capabilities`: every cell says `supported`, `emulated`, `unsupported` or `unmeasured`. A run that needs a cell you did
   not fill is refused.
2. `credentials`: which credential modes it takes, and how one becomes the environment of the child.
3. `run.agent`: the engine. It turns one run into events and one result. Without it `runtime.agent` answers `unsupported`.
   An engine that can tell the text as it is written emits `text-delta` with the raw text and a `block` that differs from the one before; the
   library cuts the secrets and counts the blocks. It emits `tool-end` when a call ended; the library makes it exactly one per call and closes
   what is open at the end. A `refused` event ends its call as `refused`; for a deny after the tool ran, emit the
   `tool-end` before it. When the engine cannot, the cells `text-delta` and `tool-end` say `unsupported`, and no end is added.
4. `hooks`, only when the engine really runs them. Leave it out and every run with hooks is refused before it starts. State in
   `agentFacts.brokenHooks` what a broken hook does, only for what the engine does: `agentContract` breaks a layer and checks it. When the
   driver states `agentFacts.program`, every usable SDK cell and hook point needs `evidence` with that version.
5. `harnessOptions`, a strict zod object, only when it has options of its own.

Then run `driverContract(driver, fixtures)` and `agentContract(subject)` from the `testing` subpath. Both must pass.

A driver from outside is not in `harnessDeclarations()`, which lists the built-in ones.

**As a built-in harness** of this package:

1. A folder `src/<name>/`. Put everything about the harness there. `facts.ts` holds what can be read without running anything (id, words,
   capabilities, hooks, profile, options schema, accounts, protocols); it imports no engine and no maker's package. The driver file spreads
   the facts and adds credentials and engines.
2. One line in `src/drivers.ts`.
3. When it has an agent engine, one line in the list of `src/declaration/index.ts`.
4. Shared files still name the built-in harnesses: the tables in `harness.ts`, `tools.ts` and `tui/chrome.ts`, and the types in
   `constants.ts`, `core/credential.ts`, `env.ts` and `runtime/index.ts`. The boundary test lists them.

## Capability cells and what was measured

`agent.capabilities` is the SDK column of the capability table for the agent cells. The README renders the table for every built-in harness.
A Claude SDK cell or hook point is `supported` or `emulated` only when a measurement passed, and it then carries `evidence`: the SDK
`version`, the Claude Code `program` that ran, the `date` and the case (`ref`). `scripts/measure-claude.ts` runs the real program against a
model on 127.0.0.1, one case per name, and writes `src/claude/measurements.ts`; the cells are built from that file. A case passes only
when its control shows that it could have failed. `driverContract` fails (`sdk-evidence`) when the pinned SDK version is not the one a
usable cell was measured with, so a new SDK version means running the script again.

| Cell or hook point | What the case shows |
| --- | --- |
| `builtin-tools-off` | no tool is offered to the model; without the guard tools are |
| `mcp-none` | a planted MCP configuration is not connected; without strict mode it is |
| `mcp-allowlist` | a tool off the `allow` list never reaches the server; a listed one does. Only with built-in tools off; the combination with them on is refused |
| `closed-env` | the program's processes do not have a variable that only the parent has |
| `settings-sources` | a planted hook does not run and planted `CLAUDE.md` files are not sent; with the sources on both happen |
| `base-url` | the model call arrives at the given base URL with the key |
| `resume` | a run in an empty config directory resumes from the store alone and keeps the session id |
| `resume-checkpoint` | a run resumed at a checkpoint sends what came before it and not what came after |
| `per-turn-usage` | one usage event for each model message |
| `structured-output` | the answer to an output schema is the output |
| `unknown-tool-detection` | a call of a tool that is not in the list is one `refused` event |
| `session-store` | entries reach the store; a failing store ends the run |
| `ephemeral` | a run without a store leaves no transcript file; with a store it leaves one |
| `max-budget` | the run ends as `budget-reached` with no further model call |
| `text-delta` | a part of a text arrives while the model still writes, the parts joined are the text, and a secret split over two of them is cut |
| `tool-end` | a call that ran ends as `done`; a call of a tool that does not exist ends as `refused` |
| `effort` | which effort word each model's request carries, see below |
| `pre-tool` | a denied call never reaches the tool server and the model sees the reason |
| `post-tool` | the pipeline hears the result of a call once |
| `prompt-submit` | the pipeline hears the prompt once |
| `stop` | a continue makes one more model call that carries the reason |
| `session-start` | the context of the session start reaches the first model call. `emulated`: the SDK never fires `SessionStart` |

Effort words that reached the model call, with Claude Code 2.1.358 (SDK 0.3.345):

| Model | Without a word | Reaches the model unchanged | Changed or dropped |
| --- | --- | --- | --- |
| none named (the program took `claude-opus-5-6`), `claude-opus-5-6`, `claude-sonnet-5-6` | `medium` | `low`, `medium`, `high`, `xhigh`, `max` | none |
| `claude-opus-4-6`, `claude-sonnet-4-6` | `high` | `low`, `medium`, `high`, `max` | `xhigh` is sent as `high` |
| `claude-haiku-4-5-20251001` | no effort | none | every word is dropped |

The declaration names the words that reach at least one of these models.

Not established, and therefore not claimed anywhere in the tables:

- whether the init tool list names `StructuredOutput` (the engine exempts that name from unknown-tool detection);
- a cancel in the middle of a real model answer (the live cancel of 2026-11-09 came after the whole answer had arrived);
- a cancel with a grandchild that outlives the leader, on a real SDK run (covered by a test with real processes);
- the platform binary bundled with the SDK package, Windows and macOS (the reap uses a POSIX process group);
- every hook point of Codex (`unmeasured`);
- Codex under its SDK.
