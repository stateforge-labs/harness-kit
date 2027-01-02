# @stateforge-labs/harness-adapters

Use the adapters for interactive terminal arguments, transcript and store readers, process state, usage and context windows, tool facts and TUI screen recognition. The supported harnesses are Claude Code, Codex, Antigravity and OpenCode.

Start with [one client per harness](#one-api-for-all-harnesses). It binds discovery, interactive commands, headless runs, agent streams, tool names and credentials to a single provider choice. A host that only needs initial arguments can still use [`interactiveArgv`](#interactive-terminal-sessions). [Harness Hooks](https://github.com/stateforge-labs/harness-kit/blob/main/packages/hooks/README.md) handles event decoding and middleware.

## Install

```sh
bun add @stateforge-labs/harness-adapters
npm install @stateforge-labs/harness-adapters
```

The Claude engine of the agent facet needs `@anthropic-ai/claude-agent-sdk`, an optional peer dependency that this package does not
install. Add it, at exactly the version the engine is written against, only for Claude Agent SDK runs. Interactive commands do not load either optional peer.

```sh
bun add --exact @anthropic-ai/claude-agent-sdk@0.3.358
npm install --save-exact @anthropic-ai/claude-agent-sdk@0.3.358
```

Node 22.13 or later, or Bun. The package uses no Bun API in its shipped code.

## Usage

```ts
import { adapterEnv } from "@stateforge-labs/harness-adapters";

const env = adapterEnv();
console.log(env.codexHome);
```

`adapterEnv(source?)` reads `HOME`, `XDG_DATA_HOME` and `CODEX_HOME` from `source` (default `process.env`). An unset or empty variable
takes its default: `HOME` falls back to the home directory, `XDG_DATA_HOME` to `$HOME/.local/share`, `CODEX_HOME` to `$HOME/.codex`.
Pass an explicit object to test a module without touching the real environment.

## Subpaths

| Import | What | Tier |
| --- | --- | --- |
| `@stateforge-labs/harness-adapters` | `HARNESS_BINARY`, `harnessBinary`, `interactiveArgv`, environment, transcript, compaction and tool helpers | 0.x, stable within 0.x |
| `@stateforge-labs/harness-adapters/antigravity` | Antigravity CLI, transcripts, tool calls, usage, options and measurements | 0.x |
| `@stateforge-labs/harness-adapters/antigravity/store` | `antigravityStorePaths` and `openAntigravityStore`. Loads `node:sqlite` | 0.x |
| `@stateforge-labs/harness-adapters/claude` | the Claude Code module | 0.x, stable within 0.x |
| `@stateforge-labs/harness-adapters/codex` | the Codex module | 0.x, stable within 0.x |
| `@stateforge-labs/harness-adapters/opencode` | the OpenCode module | 0.x, stable within 0.x |
| `@stateforge-labs/harness-adapters/opencode/agent` | the agent engine for OpenCode, `openCodeSdkEngine`, passed to `createRuntime` | 0.x, stable within 0.x |
| `@stateforge-labs/harness-adapters/opencode/store` | the OpenCode store reader. Like `antigravity/store`, it imports `node:sqlite` and may emit an experimental warning on Node 22 | 0.x, stable within 0.x |
| `@stateforge-labs/harness-adapters/tui` | the TUI screen chrome | 0.x, stable within 0.x |
| `@stateforge-labs/harness-adapters/runtime` | `createRuntime`, `Harness`, credentials, policy, results, failures and the agent types | 0.x, stable within 0.x |
| `@stateforge-labs/harness-adapters/declaration` | `harnessDeclarations`, `declarationOf`, `declarationDigest`: what each harness can do, as plain data that loads nothing that runs | 0.x, stable within 0.x |
| `@stateforge-labs/harness-adapters/engine` | the CLI engine contract for building a harness driver | experimental |
| `@stateforge-labs/harness-adapters/testing` | `fakeRuntime`, `fakeProcessRunner`, `fakeFs`, `fakeClock`, the driver contract checks, `fakeHarness` (a whole fourth driver), and for the agent facet `fakeAgentEngine`, `fakeClaudeQuery`, `claudeMessages`, `fakeTranscriptStore`, `scriptedMessagesApi` and `agentContract` | 0.x, stable within 0.x |
| `@stateforge-labs/harness-adapters/jsonl` | JSONL line readers: `readLines`, `tailOf`, `tailLines`, `readJsonl`, `growTail`, and the row helpers `parseRow`, `rowOf`, `rowsOf`, `textOf` | 0.x, stable within 0.x |
| `@stateforge-labs/harness-adapters/text` | `unfenced` (strips one code fence around an answer) and `fitBytes` (keeps the newest lines that fit a byte budget) | 0.x, stable within 0.x |
| `@stateforge-labs/harness-adapters/telemetry` | `RESOURCE_ATTRIBUTES_ENV`, `serializeJobAttribute`, `mergeResourceAttributes` and `withJobAttribute`, which add one job attribute to `OTEL_RESOURCE_ATTRIBUTES` in an environment object | experimental |

## One API for all harnesses

Available from 0.12.0. Select a harness once. The same method names and request types work with each registered driver. The [CLI reference](https://github.com/stateforge-labs/harness-kit/blob/main/packages/adapters/docs/cli-reference.md) records the audited versions, command families and interactive-only features.

```ts
import { createRuntime, type HarnessRequest } from "@stateforge-labs/harness-adapters/runtime"

const runtime = createRuntime()
try {
  const request: HarnessRequest = { action: "listSessions", limit: 5 }
  for (const { id } of runtime.listHarnesses()) {
    const client = runtime.harness(id)!
    const result = client.plan(request)
    if (result.ok) {
      const { action, scope, format } = result.value
      console.log(id, action, scope, format)
    } else {
      console.log(id, result.failure.kind, result.failure.field)
    }
  }
} finally {
  await runtime.close()
}
```

- `runtime.listHarnesses()` reports driver declarations without probing the host. `runtime.harness(id)` accepts registered aliases too, including `agy` for `antigravity`. An unknown word returns `null`.
- Inspect `client.descriptor.operations` for the allowed options, output format and scope of each action. `client.supports(action)` checks an action, while `client.plan(request)` also checks its options. Use `client.available({ timeoutMs: 2000 })` to probe the runtime machine. For remote execution resolve and check the binary on the destination.
- `client.query({ action, limit, offset }, capture)` returns identifier pages for `listModels`, `listSessions` and `listAgents` when `operation.identifiers` is true. See [identifier pages](#identifier-pages) for the exact capture contract.
- A successful plan contains immutable `argv`, beginning with the bare executable name. Pass the array to a trusted process host with shell interpretation disabled. `client.execute(request, submit)` calls your asynchronous `submit(command)` at most once and wraps the returned value in a `Result`. The host owns execution, isolation, timeouts and output filtering. Catching a rejected submission gives `submission-unknown`. Check the destination before retrying.
- `client.headless(options)`, `client.agent(options)`, `client.credentialFrom(spec)`, `client.inspectCredentials()`, `client.policyNotice(mode)` and `client.promptLimit(engine)` use the same driver and policy as the runtime methods below. Check `client.capabilities` for engine-specific support. Interactive support alone says nothing about availability of an agent engine.
- `client.tool(nativeName, input?)` labels observed events with `run_command`, `read_file`, `search_files`, `list_files`, `edit_file`, `write_file`, `apply_patch`, `web_search`, `web_fetch` or `spawn_agent`. It preserves the native name, the established class and a target when available. An unknown or ambiguous name yields `name: null`. Classification grants no permissions.

From 0.13.0, use `client.descriptor.behaviors` to discover native commands for a running interactive session. Call `client.planPrompt("goal", "Finish the migration and verify the results")` to get a single line of terminal input. The client validates the objective and returns the text without starting a process. Verify the intended CLI is ready before submitting the text once. Check the session for acceptance before continuing. Setting a goal can replace an active goal. A running CLI may have different permissions or feature availability.

| Behavior | Claude Code | Codex | OpenCode | Antigravity |
| --- | --- | --- | --- | --- |
| `goal` | [`/goal`](https://code.claude.com/docs/en/commands) | [`/goal`](https://developers.openai.com/codex/cli/slash-commands) | — | [`/goal`](https://antigravity.google/docs/commands/goal/) |
| `swarm` | — | — | — | [`/swarm`](https://antigravity.google/docs/swarm/?tab=cli) |
| `ultracode` | [`ultracode:`](https://code.claude.com/docs/en/workflows) | — | — | — |

| Action | Claude Code | Codex | OpenCode | Antigravity |
| --- | --- | --- | --- | --- |
| `start`, `resume` | terminal | terminal | terminal | terminal |
| `fork` | terminal | terminal | terminal | — |
| `help`, `version` | text | text | text | text |
| `listSessions` | active, JSON | — | saved, JSON | saved, text |
| `listModels` | — | bundled, JSON | configured, text | account, text |
| `listAgents` | — | — | text | text |
| `listMcpServers` | text | JSON | text | text |
| `listPlugins` | JSON | JSON | — | JSON |
| `listProviders` | — | — | text | — |
| `listFeatures` | — | text | — | — |
| `authStatus` | JSON | text | — | — |
| `usage` | — | — | history, text | quota, JSON |
| `serverStatus`, `remoteStatus` | — | — | — | text |

An em dash means the command planner returns `unsupported`. For example, Codex has an interactive session picker and an app-server protocol. Neither is a CLI history listing. Its bundled model catalog does not prove account access. The list output is native to the installed CLI. Output can include local paths, account details or configuration. Some commands contact services or start configured integrations. Review the action before submitting and keep raw output and prompts out of logs.

`start` accepts an optional `task` and `model`. For `resume` and `fork` also provide `session: { id: "…" }` or explicitly request `session: "latest"`. CLI acceptance of an ID does not prove that the session exists. Verify the actual session before sending further work. A task stays a single literal argument and can be visible to local process inspection.

| Additional option | Where it applies |
| --- | --- |
| `agent` | Claude Code, OpenCode, Antigravity |
| `effort` | Claude Code, Codex, Antigravity. See `descriptor.efforts`. The selected model can impose a narrower range. |
| `mode: "plan"` | Claude Code and Antigravity |
| `profile` | Codex local profile name using letters, digits, underscores and interior hyphens |
| `project` | Antigravity project name or ID |
| `limit` | Positive integer for OpenCode and Antigravity `listSessions` |

Malformed requests return `invalid`, unavailable actions or options return `unsupported` and a closed runtime returns `closed`. These failures do not call the host. The interactive planner exposes no arbitrary flags, shell commands, login changes or permission bypass.

### Identifier pages

Use `query` to show available IDs without passing raw CLI output into a model. Pass a capture callback for the host where the CLI is installed. It receives a validated command and must report the process outcome faithfully. The callback can use a local runner or a remote terminal service.

```ts
import type { HarnessCapture, HarnessClient, HarnessCommand } from "@stateforge-labs/harness-adapters/runtime"

async function models(client: HarnessClient, capture: (command: HarnessCommand) => Promise<HarnessCapture>) {
  const page = await client.query({ action: "listModels", limit: 10 }, capture)
  if (!page.ok) return page.failure
  return { scope: page.value.scope, ids: page.value.ids, nextOffset: page.value.nextOffset }
}
```

- Capture `{ code, stdout, signal, timedOut, truncated }` with a host timeout and an output budget of up to 2 MiB. Report loss explicitly. Nonzero exits, signals, timeouts, truncation and unknown shapes return failures. No stderr, titles, paths, prompts, permissions or model instructions are included in a page.
- Each result contains `id` (harness), `action`, `scope`, `ids` and `nextOffset`. Page size defaults to 20 and accepts 1–100. Pass the returned `nextOffset` as `offset` until `nextOffset` is `null`. A new query reads a fresh inventory. IDs can move between pages when the source changes.
- Claude uses `sessionId` for resumption. Its background job ID controls a different lifecycle. OpenCode 1.18.30 returns an empty stdout on success when there are no sessions. Antigravity 1.6.7 prints a table. A changed table format requires review. Codex `listModels` returns only the bundled model slugs.
- Check the local CLI and profile before calling `query`. Commands can read settings or contact a service. The host remains responsible for execution permissions. Raw `plan` and `execute` remain available for the other actions and for explicit native integrations.

## Interactive terminal sessions

Available from 0.11.0. The package exports the executable map and argument builder from its root. The following example prepares four commands without starting a process.

```js
import { HARNESS_BINARY, interactiveArgv } from "@stateforge-labs/harness-adapters"

for (const id of Object.keys(HARNESS_BINARY)) {
  const [executable, ...args] = interactiveArgv(id, "Review the diff")
  console.log(id, executable, args)
}
```

| `id` | Installed executable | Idle arguments | Arguments with a task |
| --- | --- | --- | --- |
| `claude` | `claude` | `[]` | `["--", task]` |
| `codex` | `codex` | `["--no-daemon"]` | `["--no-daemon", "--", task]` |
| `antigravity` | `agy` | `[]` | `["--prompt-interactive=" + task]` |
| `opencode` | `opencode` | `[]` | `["--prompt=" + task]` |

The helper returns a fresh array beginning with the executable name. Omit `task` for the idle form. Unknown IDs, blank tasks, NUL bytes and standalone Claude subcommands raise `TypeError`. Use a full sentence for a task such as “Review the agents” because Claude can interpret a lone `agents` as a subcommand even after `--`. Codex needs a CLI version that accepts `--no-daemon` for local process ownership.

1. On the destination, resolve the executable using the intended user's trusted `PATH`. Use the profile and working directory on that same machine. Stop if the executable or a required flag is unavailable.
2. Pass the resolved executable and remaining arguments separately to the terminal host. Keep shell interpolation disabled. The helper never installs binaries, starts processes, reads credentials or imports a vendor SDK.
3. Keep the host's terminal address. Check the process and any sign-in or workspace prompts before treating the agent as available. If a launch times out, locate the original terminal before retrying.

An initial task can start a paid turn and appear in process listings or terminal history. Use an authorized task with no credentials or private data. The terminal host owns process supervision, readiness and conversation addressing.

## Credentials and policy

A headless run names its credential. The runtime never reads a credential from the environment on its own.

| Mode | Harness | What it means |
| --- | --- | --- |
| `api-key` | Claude, Codex, OpenCode, Antigravity | Supply a `secret(...)` value. OpenCode also needs a `provider`. Consult the selected driver for endpoint overrides |
| `login-store` | Claude, Codex, OpenCode, Antigravity | the harness reuses its own sign-in. Claude's login store needs `acknowledgePolicy: true` |
| `token` | Claude | a bearer token, with `acknowledgePolicy: true` |
| `cloud` | Claude, Antigravity | Use the harness's provider settings. Antigravity accepts `selector: "adc"` |

`runtime.policyNotice(harness, mode)` returns the notice a consumer shows before the mode is used. A run whose mode needs
acknowledgement and is not acknowledged fails with `policy-not-acknowledged` before anything is spawned. `createRuntime({ allowedModes })`
refuses every mode not in the list with `credential-unsupported`. `runtime.credentialFrom(harness, spec)` builds and checks a credential
and reports a `credential` failure for a missing or empty field. `secret(value)` wraps a credential value so that it is not handled as plain text.

## Quick start

```ts
import { createRuntime, Harness } from "@stateforge-labs/harness-adapters/runtime";

const QUESTION = "What is a monad, in one sentence?";

async function main(): Promise<number> {
  await using runtime = createRuntime();
  const claude = runtime.headless(Harness.Claude, {
    credential: { mode: "login-store", acknowledgePolicy: true },
  });
  const result = await claude.run({ instructions: "Answer in one short sentence.", input: QUESTION });
  if (!result.ok) {
    console.error(`${result.failure.kind}: ${result.failure.message}`);
    return 1;
  }
  console.log(result.value.text);
  return 0;
}

process.exitCode = await main();
```

`run` returns a `Result`: `{ ok: true, value }` or `{ ok: false, failure }`. Branch on `failure.kind` (see Errors). `headless(...)` also
returns `plan(...)`, to see the invocation without running it, and `stream(...)`, which yields events as the run progresses.

## Agent runs

`runtime.agent(word, options)` returns a `Result`. On success, `agent.start(...)` returns a run with a stream of events and a `settled` result. Antigravity's agent engine communicates with `agy` through stream JSON. Codex requires a supplied engine for this API. All four interactive commands remain available through `interactiveArgv`. This release has the Claude Agent SDK engine (`@anthropic-ai/claude-agent-sdk` at
exactly 0.3.358, an optional peer dependency you add yourself, see Install). The SDK is loaded by a dynamic import at the first run, so
importing the package never loads it; a run without it ends `unavailable` with a message that names the package and the version to add.
Passing `engine: "cli"` to `runtime.agent` returns `unsupported` before anything starts. The OpenCode 2.5.1 engine is attached to the built-in `opencode` driver by default; pass
`agentEngines: { opencode: openCodeSdkEngine({ installDir }) }` from `@stateforge-labs/harness-adapters/opencode/agent` to override
the install directory or inject test seams. [OpenCode setup](https://github.com/stateforge-labs/harness-kit/blob/main/packages/adapters/docs/agent.md#opencode) says how to install OpenCode, which Node it needs, what differs and what is refused. The program below reads `ANTHROPIC_API_KEY` (and optionally `ANTHROPIC_BASE_URL`) from its own environment
and prints the answer; the library never reads a credential from the environment on its own.

```ts
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntime, Harness, secret, TOOLS_OFF } from "@stateforge-labs/harness-adapters/runtime";

const QUESTION = "What is a monad, in one sentence?";

async function main(): Promise<number> {
  const root = await mkdtemp(join(tmpdir(), "agent-quickstart-"));
  try {
    const dirs = { cwd: join(root, "cwd"), home: join(root, "home"), configDir: join(root, "config"), tmpDir: join(root, "tmp") };
    for (const dir of Object.values(dirs)) {
      await mkdir(dir);
    }
    await using runtime = createRuntime();
    const made = runtime.agent(Harness.Claude, {
      credential: { mode: "api-key", key: secret(process.env["ANTHROPIC_API_KEY"] ?? ""), baseUrl: process.env["ANTHROPIC_BASE_URL"] ?? "https://api.anthropic.com" },
      dirs,
      tools: TOOLS_OFF,
      env: { kind: "closed", set: { PATH: process.env["PATH"] ?? "" } },
    });
    if (!made.ok) {
      console.error(`${made.failure.kind}: ${made.failure.message}`);
      return 1;
    }
    const run = made.value.start({ instructions: "Answer in one short sentence.", prompt: QUESTION, maxTurns: 3 });
    for await (const event of run.events) {
      if (event.kind === "text") {
        process.stdout.write(event.text);
      }
    }
    const result = await run.settled;
    if (!result.ok) {
      console.error(`${result.failure.kind}: ${result.failure.message}`);
      return 1;
    }
    return 0;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

process.exitCode = await main();
```

- **Credential and environment.** One injected key and a mandatory base URL. The child environment is closed and built only from what the
  caller passes. The caller supplies the working, home, config and tmp directories, which must exist; the library creates none of them. Nothing
  is read from the ambient environment or from user settings.
- **Hooks.** The caller passes a `harness-hooks` `Pipeline` in `start.hooks`. For Claude the engine calls it in process through SDK hook
  callbacks; a deny also becomes a `refused` event. The SDK never fires `SessionStart`, so session context arrives with the first prompt.
- **MCP with a bearer.** Pass the token as the endpoint's `bearer`. The library writes the header as `Bearer ${VAR}` and gives the value only
  to the child environment, because a literal token lands in the child's argument list.
- **MCP allow list.** An endpoint's `allow` list is enforced with `builtins: "off"`. With built-in tools on, `runtime.agent(...)` refuses it as
  `invalid-config` on `tools.builtins`.
- **Store and resume.** `start.store` mirrors the transcript to a store the caller owns; `start.resume` continues a session from the store alone
  and, with a `recoveryPrompt`, falls back to one fresh run when the session is gone.
- **Limits.** `maxTurns` is required. `timeoutMs`, `idleTimeoutMs` and `signal` end a run.
- **Cancel.** `run.cancel()` always resolves, and only after the terminal `finished` event is emitted. The Claude engine waits at most 2.5 s for
  the stream to end, then sends `SIGKILL` to the child's process group, and gives up on confirming the tree after a bounded wait. `finished.tree`
  is `"gone"` when no process of the group was alive at the end and `"unconfirmed"` when the engine gave up. Exactly one `finished` event is
  emitted and it is last.
- **Usage.** Raw token counts per model message. No cost is computed for an agent run.

`start` also takes `harnessOptions`, the options only one harness has; for Claude `compact_at_tokens`,
with a limit you should read first. What each harness can do is also plain data, in the `declaration` subpath. Both, and how to add a harness, are
in [docs/agent.md](https://github.com/stateforge-labs/harness-kit/blob/main/packages/adapters/docs/agent.md).

The full reference, with what was measured for each capability cell, is in
[docs/agent.md](https://github.com/stateforge-labs/harness-kit/blob/main/packages/adapters/docs/agent.md); runnable examples are in
[examples/agent](https://github.com/stateforge-labs/harness-kit/tree/main/packages/adapters/examples/agent).

## Tool and env policy

`ToolPolicy` controls what the harness may use during a run: `builtins` (`"off"` or `"harness-default"`), `mcp` (an allowlist
of endpoints, or `"harness-default"`), `settings` (`"none"` or `"harness-default"`: which settings sources load), and `strict`. `TOOLS_OFF` turns every built-in and MCP
tool off; `TOOLS_DEFAULT` leaves the harness's defaults alone. A call's policy is merged with the consumer's policy by `resolveTools`.

Each axis is checked against the chosen engine's capability cells: an axis the engine cannot enforce fails with `unsupported`, and an
axis enforced only by emulation is listed as emulated in the plan. `strict` tightens this check; see the Differences per harness table.

`EnvPolicy` controls the child's environment. `{ kind: "inherit" }` (the default) starts from the caller's environment, with an optional
`transform` that filters or rewrites it. `{ kind: "closed", set, quiet }` starts from an empty environment and sets only `set`; `quiet`
suppresses the harness's own warnings about it. The runtime adds the variables a credential needs on top of either policy and records the
names in a `credential-plan` event.

## Differences per harness

The tables are rendered from the capabilities each driver declares. A cell is the support state: `supported`, `emulated` (with how),
`unsupported` (with the reason) or `unmeasured` (with the question still open). Each capability has one cell per engine. The first table is the CLI
engine; on it, a cell for an agent-only capability reads `unsupported: not-implemented`. The second table is the SDK engine, the one an agent run uses.
A Claude SDK cell is `supported` only where a dated measurement exists; [docs/agent.md](https://github.com/stateforge-labs/harness-kit/blob/main/packages/adapters/docs/agent.md#capability-cells-and-what-was-measured)
says what each measurement shows and what was not established.

CLI engine:

<!-- cells:start -->
| Capability | Claude | Codex | OpenCode | Antigravity |
| --- | --- | --- | --- | --- |
| `effort` | supported | supported | unmeasured: 2.2.6 documents provider/model#variant in --model; is there an effort flag? | supported |
| `structured-output` | supported | supported | unsupported: not-implemented | supported |
| `sessions-delete` | unsupported: not-implemented | unsupported: not-implemented | unsupported: not-implemented | unsupported: not-implemented |
| `ephemeral` | supported | supported | emulated: every run leaves a session; session delete --standalone removes it in about 0.24 s after the run (opencode v2.2.6, 2026-11-09) | emulated: agy conversations clean --yes <id> deletes conversations/<id>.db and removes brain/<id>/ |
| `cost` | supported | unsupported: harness-limit | supported | unsupported: harness-limit |
| `settings-sources` | supported | supported | emulated: an empty OPENCODE_CONFIG_DIR replaces the global config directory and OPENCODE_DISABLE_PROJECT_CONFIG and OPENCODE_DISABLE_CLAUDE_CODE are set; an AGENTS.md marker in the global config was not obeyed, global plugins untested, auth stays in the data directory (opencode v2.2.6, 2026-11-09) | unsupported: harness-limit |
| `builtin-tools-off` | supported | emulated: read-only sandbox, --ignore-user-config and --disable features; apply_patch and MCP resource tools remain | emulated: permissions deny rules in OPENCODE_CONFIG_CONTENT hide read, edit, glob, grep, shell, subagent, webfetch, websearch, execute and question; the model still lists skill, experimental_image_generate, opencode_models, opencode_session_move, opencode_session_rename, opencode_worktree_create, opencode_worktree_list (opencode v2.2.6, 2026-11-09); whether those leftovers can run is untested | unsupported: not-implemented |
| `mcp-none` | supported | emulated: --ignore-user-config drops configured MCP servers; MCP resource tools remain | unmeasured: does a deny on the MCP resource tools plus an empty config directory leave no MCP server tool callable in a headless run? | unsupported: not-implemented |
| `mcp-allowlist` | supported | unsupported: engine-limit | unsupported: engine-limit | unsupported: engine-limit |
| `mcp-stdio` | supported | supported | unsupported: not-implemented | unsupported: not-implemented |
| `closed-env` | supported | unmeasured: does a closed environment with only CODEX_HOME and PATH keep a headless run working? | unmeasured: does a closed environment keep an OpenCode headless run working? | supported |
| `base-url` | supported | unmeasured: which config key or variable points a codex run at another base url? | unmeasured: which config key points an OpenCode run at another base url? | supported |
| `resume` | unsupported: not-implemented | unmeasured: has this harness been measured for the agent facet? | unmeasured: has this harness been measured for the agent facet? | supported |
| `resume-checkpoint` | unsupported: not-implemented | unmeasured: has this harness been measured for the agent facet? | unmeasured: has this harness been measured for the agent facet? | unsupported: not-implemented |
| `per-turn-usage` | unsupported: not-implemented | unmeasured: has this harness been measured for the agent facet? | unmeasured: has this harness been measured for the agent facet? | supported |
| `unknown-tool-detection` | unsupported: not-implemented | unmeasured: has this harness been measured for the agent facet? | unmeasured: has this harness been measured for the agent facet? | unsupported: not-implemented |
| `session-store` | unsupported: not-implemented | unmeasured: has this harness been measured for the agent facet? | unmeasured: has this harness been measured for the agent facet? | unsupported: not-implemented |
| `max-budget` | unsupported: not-implemented | unsupported: not-implemented | unsupported: not-implemented | unsupported: harness-limit |
| `text-delta` | unsupported: not-implemented | unsupported: not-implemented | unsupported: not-implemented | unsupported: not-implemented |
| `tool-end` | unsupported: not-implemented | unsupported: not-implemented | unsupported: not-implemented | unsupported: not-implemented |
<!-- cells:end -->

SDK engine:

<!-- sdk-cells:start -->
| Capability | Claude | Codex | OpenCode | Antigravity |
| --- | --- | --- | --- | --- |
| `effort` | supported | unsupported: not-implemented | supported | supported |
| `structured-output` | supported | unmeasured: has this harness been measured for the agent facet? | supported | supported |
| `sessions-delete` | unsupported: not-implemented | unsupported: not-implemented | unsupported: not-implemented | unsupported: not-implemented |
| `ephemeral` | supported | unsupported: harness-limit | supported | emulated: agy conversations clean --yes <id> deletes conversations/<id>.db and removes brain/<id>/ |
| `cost` | unsupported: not-implemented | unsupported: not-implemented | unsupported: not-implemented | unsupported: not-implemented |
| `settings-sources` | supported | unsupported: not-implemented | supported | unsupported: harness-limit |
| `builtin-tools-off` | supported | unsupported: not-implemented | supported | emulated: fail-closed PreToolUse hook denies all tools except call_mcp_tool (and finish when outputSchema is set); built-in tools remain listed in init.tools |
| `mcp-none` | supported | unsupported: not-implemented | supported | emulated: empty mcp_config.json (mcpServers: {}) disables MCP servers and PreToolUse denies any call_mcp_tool |
| `mcp-allowlist` | supported | unsupported: not-implemented | supported | emulated: run-scoped 0600 mcp_config.json mounts only requested endpoints with bearer headers and PreToolUse enforces (ServerName, ToolName) allowlists |
| `mcp-stdio` | unsupported: not-implemented | unsupported: not-implemented | unsupported: not-implemented | unsupported: not-implemented |
| `closed-env` | supported | unmeasured: does a closed environment keep a Codex SDK run working? | supported | supported |
| `base-url` | supported | unsupported: not-implemented | supported | supported |
| `resume` | supported | unmeasured: has this harness been measured for the agent facet? | supported | supported |
| `resume-checkpoint` | supported | unmeasured: has this harness been measured for the agent facet? | supported | unsupported: not-implemented |
| `per-turn-usage` | supported | unsupported: not-implemented | supported | supported |
| `unknown-tool-detection` | supported | unmeasured: one exec tool nests the other tools; can an unknown tool be told apart? | supported | supported |
| `session-store` | supported | unsupported: harness-limit | supported | supported |
| `max-budget` | supported | unsupported: not-implemented | unsupported: not-implemented | unsupported: harness-limit |
| `text-delta` | supported | unsupported: not-implemented | unmeasured: has the measuring script run this cell? | supported |
| `tool-end` | supported | unsupported: not-implemented | unmeasured: has the measuring script run this cell? | supported |
<!-- sdk-cells:end -->

## Errors

Every failure is a `RunFailure` with a `kind`, a `message` and kind-specific fields. Handle every kind and keep a default branch for any kind you do
not recognise.

| Kind | Meaning and consumer action | Emitted by |
| --- | --- | --- |
| `invalid-config` | a field of the runtime or run configuration is malformed; fix the call site and do not retry | CLI engine, runtime |
| `unknown-harness` | the harness id is not registered with the runtime; check the id against `Harness` | runtime |
| `credential` | a credential field is missing, empty or not a secret; supply it and do not retry unchanged | CLI engine, runtime |
| `credential-unsupported` | the mode is unknown, not offered by the harness, or not in `allowedModes`; pick another mode | CLI engine, runtime |
| `policy-not-acknowledged` | the mode needs acknowledgement; show `notice` to the person, then retry with `acknowledgePolicy: true` | CLI engine |
| `credential-mismatch` | the login the harness reports differs from the one requested; sign in as the requested account | CLI engine |
| `auth-rejected` | the harness rejected the credential; ask for a new one, do not loop | CLI engine |
| `timeout` | the run passed `timeoutMs`; retry with a larger budget or a smaller task | CLI engine |
| `aborted` | the caller's signal aborted the run; treat as a cancellation from the caller | CLI engine |
| `exit` | the harness exited with a non-zero code or signal; read `stderrTail` for the reason | CLI engine |
| `unparsable` | the harness output could not be read; report the version and `reason` | CLI engine |
| `unavailable` | the binary is missing, failed to spawn, the scratch directory could not be made, the runtime is closed, or an internal error occurred; check `reason` | CLI engine |
| `too-large` | an input (`instructions`, `input` or `environment`) is over its limit; shorten it and compare `limitBytes` with `actualBytes` | CLI engine |
| `output-too-large` | the output is over the stdout limit; ask for a shorter answer | CLI engine |
| `unsupported` | the chosen engine cannot enforce a capability the call requires (see `capability`, `why`); change the policy or the engine | CLI engine, runtime |
| `tool-server-failed` | a tool server the run asked for failed to start; check the server named in `server` and its command | CLI engine |
| `cancelled` | the caller called `cancel()` on an agent run; not a failure to retry | agent facet |
| `max-turns` | an agent run reached `maxTurns` without ending; raise the limit or narrow the task | agent facet, CLI engine |
| `no-output` | an agent run ended without a result, or without the structured output that was asked for | agent facet |
| `store-failed` | the transcript store rejected an append; `reason` is the store's redacted message | agent facet |
| `session-not-found` | the session to resume does not exist and no `recoveryPrompt` was given | agent facet |
| `hook-broken` | the last `Stop` hook check of an agent run broke, so the run does not count as done; fix the pipeline and run again | agent facet |
| `no-credit` | the model account has no credit; top it up, do not retry | agent facet |
| `limit-reached` | the model account reached a limit; wait until `opensAt` when it is set | agent facet |
| `overloaded` | the model API is overloaded; retry later | agent facet |
| `budget-reached` | the run stopped at its spending budget; raise it or narrow the task | agent facet |

The CLI engine emits 16 of the 26 kinds. The other ten are emitted by the agent facet or the runtime; a consumer of the CLI engine should
still handle them. The agent facet also emits `invalid-config`, `unsupported`, `credential`, `timeout`, `aborted` and `unavailable`; see
[docs/agent.md](https://github.com/stateforge-labs/harness-kit/blob/main/packages/adapters/docs/agent.md#failures).

## Lifecycle

`createRuntime(config?)` returns a `Runtime` that is an `AsyncDisposable`, so `await using runtime = createRuntime()` closes it at the end
of the block. `close()` waits for runs in flight, then removes the scratch directories the runtime made, except those kept for a run that
asked to keep them. After `close()`, a call fails with `unavailable: runtime-closed`.

Each run gets a private working directory named with the prefix `stateforge-adapters-cwd-` under the temporary root (`TMPDIR`, falling back
to the system default). `runtime.sweep({ olderThanMs })` removes directories with that prefix, and the older scratch prefixes, that are
older than the given age.

## Stability tiers

- **Stable within 0.x**: the root, `claude`, `codex`, `opencode`, `opencode/store`, `tui`, `runtime`, `testing`, `jsonl` and `text` subpaths. A minor release may
  add exports and failure kinds; a consumer's `switch` on `kind` keeps a default branch for that reason.
- **Experimental**: the `engine` and `telemetry` subpaths, and the driver-authoring and port types that `runtime` re-exports (`Drivers`, `HarnessDriver`, `CredentialFacet`,
  `RunFacet`, `Clock`, `ProcessRunner`, `ProcessSpec`, `RunningProcess`, `RuntimeFs`, `ProbeIo`, `Availability`, `Profile`). Their shapes may change in a minor release.
- **Internal**: anything not exported from a subpath. The package ships only `dist/`.

Until 1.0 a minor release may change a type in a breaking way; the CHANGELOG marks every such change.

## Residue

These facts were measured on 2026-11-09 against the harness versions named. Each one is a reason the driver does what it does; a new harness
version may change them.

- **OpenCode v2.2.6**: `opencode run` has no `--pure` flag and no flags for tools or base URL. Without `--standalone` it uses a shared
  background service that ignores per-call environment, so `--standalone` is required. Setting `OPENCODE_CONFIG_DIR` to an empty directory
  replaces the global config directory. The run was measured with `OPENCODE_CONFIG_DIR`, `OPENCODE_DISABLE_PROJECT_CONFIG` and
  `OPENCODE_DISABLE_CLAUDE_CODE` set together; which of the three alone is enough to isolate it was not isolated. The V2 permission deny rules hide `read`, `edit`, `glob`, `grep`, `shell`,
  `webfetch`, `websearch`, `execute`, `question` and `subagent`, but `skill`, `experimental_image_generate` and the `opencode_*` meta tools
  remain. Tools-off on OpenCode is therefore emulated, with those leftovers named, and the leftovers are unmeasured.
- **OpenCode sessions**: each run leaves a session. `opencode session delete --standalone <id>` removes it in about 0.24 s. Auth lives in the
  data directory, so a run must keep that directory reachable.
- **Codex**: `CODEX_HOME` set through the environment isolates configuration and hooks from the user's home directory. `apply_patch` cannot be
  removed, so tools-off on Codex is emulated under a read-only sandbox.

## Observability

`createRuntime({ onEvent })` receives a `LibraryEvent` for each step:

- `spawn` and `exit`: the harness, the engine, the purpose of the process, its argument count, and for `exit` the code, the signal, the
  duration and the outcome. Arguments are counted, not printed.
- `credential-plan`: the mode and the names of the variables injected and stripped.
- `engine-selected`: the engine a run uses.
- `cwd-created` and `cwd-removed`: the private working directory and whether it was kept.

Events are for logging and metrics.

## Orphans

Each harness process starts detached, in its own process group, and a timeout or an abort signals that group, so the harness's child
processes are signalled with it. `close()` waits for runs in flight before it removes any directory, so a directory is not removed under a
running harness.

## TUI screen chrome

Use `tuiChrome("antigravity")` for Antigravity or import `ANTIGRAVITY_TUI_CHROME` from `@stateforge-labs/harness-adapters/antigravity`. The named constants below are exported by `/tui`.

`@stateforge-labs/harness-adapters/tui` lists the lines each harness's interactive screen draws around the conversation: borders, the
prompt, key hints, spinners and status footers. A screen reader strips them before it reads the text. Each harness has its own list,
so a Claude footer is not treated as chrome for Codex or OpenCode.

| Export | What |
| --- | --- |
| `CLAUDE_TUI_CHROME`, `CODEX_TUI_CHROME`, `OPENCODE_TUI_CHROME` | `{ boxOnly, lines }`: one border class and a list of line patterns per harness |
| `tuiChrome(harness)` | the record for one harness |
| `isChromeLine(harness, line)` | `true` when the line is a border row, blank, or matches one of the harness's patterns |
| `TuiChrome` | the record type |

```ts
import { isChromeLine } from "@stateforge-labs/harness-adapters/tui";
import { Harness } from "@stateforge-labs/harness-hooks";

isChromeLine(Harness.Claude, "  ⏵⏵ auto mode on (shift+tab to cycle)"); // true
isChromeLine(Harness.Codex, "  ⏵⏵ auto mode on (shift+tab to cycle)"); // false
```

The patterns carry no `g` or `y` flag, so `test()` is stateless. The Claude list is a consumer's screen reader list, with the empty prompt widened to accept a no-break space after the chevron (the captured idle screen has one). The Codex
and OpenCode lists were built from their idle screens (`fixtures/codex/screens/idle.txt`, `fixtures/opencode/screens/idle.txt`).

Anything not listed is internal. The package ships only `dist/`; the fixtures stay in the repository.

## License

MIT. See [LICENSE](LICENSE).
