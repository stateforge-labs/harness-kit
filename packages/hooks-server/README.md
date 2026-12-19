# @stateforge-labs/harness-hooks-server

An HTTP service that receives the hook events of Claude Code, Codex and OpenCode and answers each one in that harness's own format.
It puts [`@stateforge-labs/harness-hooks`](https://github.com/stateforge-labs/harness-kit/blob/main/packages/hooks/README.md) behind `POST /hook/<harness>`. On each request it checks admission (a bearer
token, or loopback only), writes one JSON line to the log, and runs the middleware modules you name in `HOOK_MIDDLEWARE`. It shuts down
gracefully on SIGTERM and SIGINT.

## Requirements

- Bun 1.4.4 (pinned in [`mise.toml`](https://github.com/stateforge-labs/harness-kit/blob/main/mise.toml)). The server uses `Bun.serve`
  and runs from source; no Node build exists for it. Other Bun versions are not tested.
- The `service` installer command writes a systemd user unit, so it needs systemd and `systemctl --user`. The other installer commands
  only write files.

## Install

This package is not published to npm. In the repository, run `bun install` at the root, then start the server from this folder.

## License

MIT. See [LICENSE](../../LICENSE).

## Run

```sh
bun run start
PORT=0 HOOK_TOKEN=change-me bun src/server.ts
```

On start the server prints the listening address, for example:

```text
HOOK_TOKEN is empty: auth disabled (loopback only)
harness-hooks listening on 127.0.0.1:8787
```

The first line is a warning that appears only when `HOOK_TOKEN` is empty.

In code, build a server from a config and the adapters. Both inputs are required, so a half-configured server cannot be built. Layers
are added outermost first. `build()` is asynchronous and returns the running endpoint (`address` and `close()`). The built-in policy always runs innermost, so every layer sees its reply and can change it.

```ts
import { adapters } from "@stateforge-labs/harness-hooks";
import { ServerConfig } from "./src/config.ts";
import { HookServerBuilder } from "./src/server.ts";

const server = await new HookServerBuilder()
  .withConfig(new ServerConfig())
  .withAdapters(adapters)
  .build();
console.log(server.address);
```

## Environment variables

Every setting is an environment variable. They are validated when the server starts. A bad value prints one message that lists every
invalid setting and exits with code 2. The message never contains the token.

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8787` | Listening port. `0` asks the system for a free port |
| `HOOK_HOST` | `127.0.0.1` | Listening address. A non-loopback address requires `HOOK_TOKEN` |
| `HOOK_SOCKET` | empty | Absolute path of a unix socket to serve on instead of `PORT`/`HOOK_HOST`. The file is created readable by its owner only, a stale one is removed on start, and a file that is not a socket, or a socket another server answers on, stops the start |
| `HOOK_TOKEN` | empty | Bearer token for `POST /hook/<harness>`. Empty means loopback only (Host and content-type are checked on a socket too) |
| `HOOK_LOG_FILE` | `./data/events.jsonl` | JSONL log. It rotates to `<file>.1` at `HOOK_LOG_MAX_BYTES`. `-` writes each line to stdout and never touches the file system |
| `HOOK_LOG_MAX_BYTES` | 100 MiB | Size at which the log rotates |
| `HOOK_LOG_PAYLOAD` | off | `1` also logs the full payload. For debugging only; it can contain prompts and tool input |
| `HOOK_MAX_BODY_BYTES` | 32 MiB | Larger request bodies get `413` |
| `HOOK_SHUTDOWN_GRACE_MS` | `5000` | Time to wait for requests in flight on shutdown, before they are closed |
| `HOOK_MIDDLEWARE` | empty | Comma-separated absolute paths of middleware modules. Each exports a `Middleware` or an array of them |
| `HOOK_MIDDLEWARE_TIMEOUT_MS` | `2000` | A middleware layer slower than this is skipped |
| `HOOK_ADMISSION` | empty | `token`, `loopback` or `trusted-proxy`. Empty means `token` when `HOOK_TOKEN` is set and `loopback` otherwise. `trusted-proxy` with `HOOK_TOKEN` set is refused at start (exit 2): the gateway's identity is the only credential. See [Behind a gateway](#behind-a-gateway) |
| `HOOK_IDENTITY_UID_HEADER`, `HOOK_IDENTITY_USER_HEADER`, `HOOK_IDENTITY_GROUPS_HEADER`, `HOOK_IDENTITY_LOCALE_HEADER` | `x-eng-uid`, `x-eng-user`, `x-eng-groups`, `x-eng-locale` | The headers `trusted-proxy` admission reads the identity from |
| `HOOK_CLAIMS` | `project,role,domain` | The claim names the server accepts. Each is read from the request header `x-hook-<name>` |
| `HOOK_BUDGET_MS` | `1500` | Time one hook may take in the pipeline. When it runs out the answer is `{}` (or the deny of a fail-closed pipeline). `0` turns it off. Worktree events are exempt |
| `HOOK_INSTALL_DIR` | empty | Absolute path of the install bundle (`manifest.json` and the files it lists, including the compiled clients `bin/<platform>/harness-hooks.gz`; the bundle is not signed, and the gateway authenticates every download). When set, `GET`/`HEAD /install/<path>` serves those files (binaries streamed from disk, never held in memory), and `GET /install/manifest` and `/install/manifest.txt` answer the negotiation (see Endpoints) with the same admission as `/hook` (the JSON content-type check is for `POST` only). The server checks every file against the manifest at start; on a mismatch or a missing bundle it logs one error and `/install` answers 404, while `/hook` and `/healthz` keep working. Unset: `/install` answers 404. Files carry an `ETag` (the sha256, `If-None-Match` gets 304); every file is `private, no-cache`. Each request logs one line with the method, the manifest path, the status and the bundle version, and no header |
| `HOOK_POLICY_URL` | empty | Base URL of the policy service. Empty turns the policy middleware and the usage report off |
| `HOOK_POLICY_CALLER` | `hooks-server` | Caller name sent as `x-eng-internal-caller`. It names the service; it is not a credential |
| `HOOK_POLICY_TOKEN` | not supported | hooks-server has no login of its own for the policy service and holds no static token. A set `HOOK_POLICY_TOKEN` stops the server at start (exit 2) and names the setting. The call forwards the person's identity instead (see Policy) |
| `HOOK_POLICY_TIMEOUT_MS` | `800` | Time one policy request may take |
| `HOOK_POLICY_DEFAULT_TTL_S` | `300` | Unused: the contract requires `ttl_s` in every answer, so a policy always gives its own. Kept so that existing configs still load |
| `HOOK_POLICY_CACHE_MAX` | `1000` | Policies kept in memory, one per (user, project, role, domain, agent type, locale) |
| `HOOK_USAGE_BATCH_SIZE`, `HOOK_USAGE_FLUSH_MS`, `HOOK_USAGE_QUEUE_MAX`, `HOOK_USAGE_RETRIES`, `HOOK_USAGE_TIMEOUT_MS` | `50`, `5000`, `1000`, `3`, `2000` | The usage report: batch size, flush interval, queue bound (a full queue drops the new record), retries per batch and time per request |

Clients read their own variables on every call. They are used by the command shim and by the OpenCode plugin, not by the server:

| Variable | Default | Meaning |
| --- | --- | --- |
| `HOOK_URL` | `http://127.0.0.1:8787` | The server to post to |
| `HOOK_TOKEN` | empty | Bearer token sent to the server. Never printed |
| `HOOK_SHIM_TIMEOUT_MS`, `HOOK_PLUGIN_TIMEOUT_MS` | `5000` | Give up on the server after this long |
| `HOOK_SHIM_FAIL`, `HOOK_PLUGIN_FAIL` | `open` | `closed` refuses the pre-tool call (and the shim's PermissionRequest) when the server fails |
| `HOOK_SHIM_DENY_REASON`, `HOOK_PLUGIN_DENY_REASON` | a fixed refusal text | The refusal text in closed mode |
| `HOOK_PLUGIN_MAX_CONTINUES` | `8` | Continues in a row per session |
| `HOOK_SHIM_DEBUG` | off | `1` says on stderr why the shim failed |
| `HOOK_HEADERS_HELPER` | empty | A shell command that prints a JSON object of request headers, the contract of Claude Code's MCP `headersHelper`. The shim sends them (they replace `HOOK_TOKEN`). See [Header helper](#header-helper) |
| `HOOK_HEADERS_HELPER_TIMEOUT_MS` | `3000` | Time the helper may run. The helper and the request share the shim's `HOOK_SHIM_TIMEOUT_MS` |
| `HOOK_HEADERS_CACHE_DIR` | `$XDG_STATE_HOME/harness-hooks/headers` | Where the shim keeps the helper's answer until its token expires |
| `HOOK_SHIM_ENV_HEADERS` | empty | `ENV_NAME=claim` pairs, comma separated. The shim sends the value of each set variable as the header `x-hook-<claim>` |

The installer reads `XDG_CONFIG_HOME`, `XDG_STATE_HOME` and `CODEX_HOME` for the default locations of its files.

## Exit codes

| Process | Code | Meaning |
| --- | --- | --- |
| Server | 0 | Stopped cleanly on SIGTERM or SIGINT, after the log was flushed |
| Server | 1 | The grace period ran out with requests still open (they were closed), or a second signal arrived while shutting down |
| Server | 2 | Invalid configuration, or a `HOOK_MIDDLEWARE` module failed to load or has the wrong shape |
| Installer (`scripts/install.ts`) | 0 | Printed or applied the configuration |
| Installer | 1 | Usage error, an invalid `--url`, a file with different content that it will not overwrite, `claude --apply`, or a failed `systemctl --user` call |

## Connect a harness

`scripts/install.ts` prints the configuration and writes it only with `--apply`:

| Command | What it does |
| --- | --- |
| `bun scripts/install.ts claude` | Prints the `hooks` block for Claude Code's `settings.json`. It is never written, because those settings live in your dotfiles. Every hook gets a 10 s timeout, and the two worktree hooks get 60 s |
| `--hook-set all` or `eng` | `all` (the default) prints every event, as above. `eng` prints only the five command hooks of the engineering set (SessionStart, SubagentStart, PreToolUse on `Agent\|Bash`, PostToolUse on `Agent`, SubagentStop), each running the TypeScript shim with a 10 s timeout. `eng` needs `--url` and `--headers-helper`. `--hook-set`, `--headers-helper` and `--env-headers` are accepted only for `claude` |
| `--headers-helper <cmd>` | A command that prints the identity headers as a JSON object (`HOOK_HEADERS_HELPER`). The shim runs it as one command string with `sh -c`, so arguments are allowed inside the string (quote any path that has a space). It is added to the command hooks the block prints; with `--hook-set all` that is SessionStart and Setup, and the http hooks carry no helper. It needs the TypeScript shim, so `--shim curl` and `--socket` are refused with it |
| `--env-headers <ENV=claim,...>` | With `--hook-set eng`, replaces the default `ENG_PROJECT=project,ENG_AGENT_ROLE=role` (`HOOK_SHIM_ENV_HEADERS`), which sends those env vars as `x-hook-<claim>` headers. Each ENV name is upper case and each claim is lower case, up to 32 characters of `a-z`, `0-9`, `_` and `-` |
| `bun scripts/install.ts codex [--apply] [--codex-home <dir>]` | Codex `hooks.json`, with command hooks that run the shim |
| `bun scripts/install.ts opencode [--apply] [--config-dir <dir>]` | Bundles the plugin into one file, `plugins/harness-hooks.js`. It removes an older `harness-hooks.ts` |
| `bun scripts/install.ts service [--apply] [--unit-dir <dir>] [--no-systemctl]` | The systemd user unit that runs this server |

A flag value may not start with `--`, and an unknown option (including `--flag=value` style) or a repeated `--hook-set`, `--headers-helper`, `--env-headers` or `--url` is refused with an `install:` message.

`claude` and `codex` register one shim per hook event. `--shim auto|curl|ts` chooses it: the curl shim, a POSIX sh script written to `--shim-dir`
(default `$XDG_STATE_HOME/harness-hooks/bin`) as `harness-hooks-<harness>.sh`, is the default when curl 7.55.0 or later is on PATH; the TypeScript shim
(`bun hook-shim.ts`) is the fallback and is never changed. The script gets the event name as its argument and bakes in the URL (or `--socket <path>`),
`HOOK_SHIM_TIMEOUT_MS`, `HOOK_SHIM_FAIL` and `HOOK_SHIM_DENY_REASON` as they are when it is installed; `HOOK_TOKEN` and `HOOK_SHIM_DEBUG` are read from
the environment on every call. The token never reaches curl as an argument, and the mechanism follows the curl on PATH: curl 8.3.0 or later reads `HOOK_TOKEN` from its environment; curl 7.55.0 up to 8.3.0 reads a header file `harness-hooks-<harness>.header`, which the installer writes next to the script with mode 0600 from `HOOK_TOKEN` when it is set, and uses no token mechanism when it is not (loopback or a user-only socket). Run the installer with `HOOK_TOKEN` set to the server's token when the server needs one. With the curl shim, `claude --apply` writes the script only,
because the settings stay in your dotfiles. `service --socket <path>` makes the unit serve on that socket.

A unix socket with the curl shim, end to end:

```sh
SOCK="$XDG_RUNTIME_DIR/harness-hooks.sock"
bun scripts/install.ts service --socket "$SOCK" --apply
bun scripts/install.ts codex --shim curl --socket "$SOCK" --apply
```

The first command writes the service unit that serves on the socket. The second writes `harness-hooks-codex.sh` and a Codex `hooks.json` that runs it. `--shim ts`
keeps the TypeScript shim, which cannot reach a socket, so `--socket` with `--shim ts` is refused; with `--shim curl` the install stops when curl is older than 7.55.0 or missing. `--shim auto` then picks the TypeScript shim.

`claude`, `codex` and `service` take `--url <base>` (default `http://127.0.0.1:8787`) and write it into the config. `opencode` ignores
`--url`, because the plugin reads `HOOK_URL` from OpenCode's environment.

The `eng` set is for the gateway. The launcher sets `ENG_PROJECT` and `ENG_AGENT_ROLE` in the environment of each agent, and the shim sends them to the server as the `project` and `role` claims:

```sh
bun scripts/install.ts claude --hook-set eng --url https://hooks.example.internal --headers-helper "$HOME/bin/eng-headers"
```

The helper prints a JSON object such as `{"x-eng-uid":"<uid>"}`, and the shim caches it on disk until its `exp`. Merge the printed block into `settings.json` by hand, as for the other sets.

Nothing changes without `--apply`. An existing file with different content is never replaced; merge it by hand. The plugin bundle is the
installer's own file, so the installer updates it.

That block is for a checkout. A machine without one gets its hooks from the install bundle (`install.sh`, see the repository README): there the transport per event comes from the
capability matrix, not from this installer.

## Requests and log lines

A hook request is a JSON body posted to `/hook/<harness>` (`/hook` alone is the Claude Code route). A `PreToolUse` request from Claude
Code looks like this, abbreviated:

```http
POST /hook/claude HTTP/1.1
content-type: application/json

{"session_id":"fx-PreToolUse-2","hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"..."},"cwd":"...", ...}
```

The response is the harness's own answer. When no layer decides anything, it is `{}`:

```json
{}
```

Each request writes one line to `HOOK_LOG_FILE`. Only allowlisted fields are written ([ADR 0004](https://github.com/stateforge-labs/harness-kit/blob/main/docs/decisions/0004-the-log-is-an-allowlist.md)):

```json
{"ts":"2026-11-08T23:22:10.148Z","harness":"claude","event":"PreToolUse","session_id":"fx-PreToolUse-2","tool_name":"Bash","keys":["cwd","effort","hook_event_name","permission_mode","prompt_id","session_id","tool_input","tool_name","tool_use_id","transcript_path"],"known":true,"missing":[],"wrong_type":[],"permission_mode":"auto","subagent_type":null,"model":null,"advised":false}
```

The log holds key names and counts, never the text of prompts or tool input (unless `HOOK_LOG_PAYLOAD=1`).

The server serves the hook endpoint of `@stateforge-labs/harness-hooks/endpoint` and passes it the callbacks that write the log and the fault messages to
stderr; the library itself logs nothing.

## Header helper

The shim can get its request headers from a command, with the contract of Claude Code's MCP `headersHelper`: the command prints one JSON
object of header names and string values and exits 0. Set `HOOK_HEADERS_HELPER` to the command. The helper that gets a token for an MCP
entry can serve the hooks too.

- The shim reads the `exp` claim of the JWT in the `authorization` header the helper prints and keeps the headers in
  `HOOK_HEADERS_CACHE_DIR` (directory `0700`, file `0600`) until 30 s before it. A token with no readable `exp` is never cached, so the helper
  runs on every hook.
- The shim drops `content-type`, `content-length`, `host` and `connection` from the helper's output. A name or value that is not a plain
  header (a CR or LF, a character outside a token) makes the whole output invalid.
- The helper, the cache read and the request share one deadline, `HOOK_SHIM_TIMEOUT_MS` (5 s). A helper that fails, times out or prints
  something invalid makes the shim answer `{}` (or the deny of `HOOK_SHIM_FAIL=closed`) without sending the hook. Header values are never printed, not even with `HOOK_SHIM_DEBUG=1`.
- `HOOK_SHIM_ENV_HEADERS=ENG_PROJECT=project,ENG_AGENT_ROLE=role` sends those variables as `x-hook-project` and `x-hook-role`. A value
  outside `A-Za-z0-9._:@/-` or longer than 128 characters is not sent. The helper cannot override these headers.
- Only the TypeScript shim runs the helper. The curl shim does not.

## Behind a gateway

`HOOK_ADMISSION=trusted-proxy` is for a server that only a gateway can reach. The gateway checks the caller's JWT and writes the identity
headers; the server trusts them.

- No token check and no `Host` check. A request without a JSON content type gets `415`, and a request whose uid header (`HOOK_IDENTITY_UID_HEADER`, default `x-eng-uid`)
  is missing, empty or longer than 256 characters gets `401`.
- The identity (uid, user, groups, locale) is read only from the configured headers. A middleware layer reads it as `ctx.identity`.
- The claims (`ctx.claims`) are the headers `x-hook-<name>` for the names in `HOOK_CLAIMS`, with values that match `A-Za-z0-9._:@/-` and are at most 128 characters long. They are what the caller says about itself, not who it is. Check them against the identity before you trust them.
- **The network is the boundary.** Anyone who can reach the port can send any identity. Allow ingress only from the gateway (a NetworkPolicy), and make the gateway replace every client copy of the identity headers.
- `HOOK_HOST` may be a non-loopback address in this mode without a token.

## Policy and usage

With `HOOK_POLICY_URL` set the server runs two more layers around your `HOOK_MIDDLEWARE` layers. Both need `trusted-proxy` identity: a request without one passes through untouched.

**Policy** (`src/policy/`). The effective policy comes from `POST <HOOK_POLICY_URL>/internal/v1/agent-policy/resolve` (body: the principal, project, domain, role and agent type; headers: `x-eng-internal-caller: <HOOK_POLICY_CALLER>` and the identity headers the gateway wrote, forwarded as they are; never `authorization` and never `x-eng-internal-token`).

- **No login of its own.** hooks-server never logs in to the policy service: no token request, no `authorization` header, no static token. The OHS leg is an internal call that forwards the person's identity (`x-eng-uid`, `x-eng-user`, `x-eng-groups`, `x-eng-locale`) and names the service with `x-eng-internal-caller`. The tenancy is the boundary: allow OHS ingress from the hooks-server pod only (a NetworkPolicy), and hooks-server ingress from the gateway only.
- One request per (uid, project, role, domain, agent type, locale), cached for the `ttl_s` of the answer. Requests in flight for the same key share one call, and the cache never serves one user's policy to another. Only a UUID uid is sent: an identity whose uid is not a UUID is treated as no identity (no request, untouched pass-through).
- The request body `principal` holds only `uid`, `user` and `groups`. The language comes only from the `x-eng-locale` header, which is still sent when known, together with the other `x-eng-*` identity headers.
- A slow service (`HOOK_POLICY_TIMEOUT_MS`), an error or an invalid document gives the last good copy, and nothing at all when there is none. Any non-200 answer fails open the same way: `404 PROJECT_NOT_FOUND` (a project the person cannot read), `403` (a role the person may not take) and `422` (a bad body) all give `{}` with no built-in rule text, and the key is not asked again for 5 s.
- The answer must match `EffectivePolicySchema` (`src/policy/schema.ts`). `sha256`, `ttl_s` (an integer from 0 to 86400) and `layers` are required: a document without one is invalid. `origins` is optional and ignored. The rest: `contexts` (`session_start`, `subagent_start`), `roles` (`models`, `efforts`, `subagent_types`, `max_brief_chars`, `needs_owner_ok`), `child_agents` (`id`, `launcher`, `account`, `forbid`, `message`) and `domains` (`route`, `tool_prefixes`, `guides`, `kind`). A domain `route` matches `^/[A-Za-z0-9._/-]*$` (for example `/eng/core`), `kind` is `coordinator` or `specialist` (read as a string), `guides` are skill names such as `proactive-design`, and `tool_prefixes` are gateway prefixes such as `proj_` and `cad_`. `test/fixtures/effective-policy.json` is a sample of the eng shape.
- `SessionStart` and `SubagentStart` get the policy text plus a line `policy sha256: <hash>`, and not the built-in text.
- `PreToolUse` on `Agent` checks, in this order: the subagent types the caller's role may start, the model, the effort, the brief length, and then `needs_owner_ok` (the reply is `ask`). On `Bash`, each `child_agents` rule whose `launcher` pattern matches the command must also match `account` and must not match `forbid`. On an `mcp__<server>__<tool>` tool, the tool part (everything after the second `__`, or the whole name when it has no such form) is matched against the `tool_prefixes`; the full name is matched too, so a `mcp__billing__` style prefix still works. A tool of another domain's prefixes is refused unless it also belongs to the caller's own domain, and the `Fix:` hint names that domain's route (for example `/eng/core`). Tools that no domain manages pass. Every deny has a reason and a `Fix:` hint. Only those tools ask the service.

**Usage** (`src/usage/`). One record per agent run and one per deny or ask, sent in batches to `POST <HOOK_POLICY_URL>/internal/v1/agent-usage`. The answer is `200` with `{"stored": n}`; any 2xx is success and the body is not read.

- Every POST carries `x-eng-internal-caller` and an `idempotency-key` header, and never `authorization` or `x-eng-internal-token`.
- A batch holds the records of one person only. The POST carries that person's identity headers, as the policy call does: `x-eng-uid` (the records' `uid`), and `x-eng-user`, `x-eng-groups` (comma-joined) and `x-eng-locale` when the gateway set them. The service stores a record only when its `uid` is the forwarded `x-eng-uid` (the tenancy rule), so the sink sends one POST per person. A flush sends every queued person's batch, one after the other. An identity value that cannot be sent as a header (a control character, or a character above U+00FF) is left out, on the usage and the policy call.
- The `idempotency-key` header is 1 to 200 characters (a UUID here). A retry sends the same key; the next batch gets a new one.
- A record whose `uid` is not a UUID has no person, so it is dropped and counted in the drop report; a UUID in capitals is sent in lower case, in the record and in `x-eng-uid`. A `project` is a handle (`owner/slug`), a slug or an id, up to 200 characters; a longer one is sent as `null`. The other name fields keep the 64-character name pattern.

- The records join `PreToolUse` and `PostToolUse` of an `Agent` call (by `tool_use_id`) with `SubagentStart` and `SubagentStop` (by agent id) and give model, start, stop, duration, tool uses and tokens when the harness sends them.
- A record has only the allow-listed fields (`src/usage/record.ts`), which are the fields of the contract pinned in `test/fixtures/agent-usage-fields.json`. The service refuses a whole batch when one record has any other field. The session is its SHA-256, a prompt is its length and SHA-256, and no text, command or path is ever sent.
- The queue is bounded and the send is asynchronous, so the hook never waits for it. A full queue drops the new record; a failed batch is retried with back-off and then dropped. On SIGTERM the queue gets a short time to flush.

## Container image

`deploy/docker/Dockerfile` builds the server on `oven/bun:1.4.4`, with production dependencies only. It runs as user 1000 with no writable path, so a read-only root file system works. It logs to stdout (`HOOK_LOG_FILE=-`), listens on `0.0.0.0:8787` and does not set an admission mode: set `HOOK_ADMISSION=trusted-proxy` (or `HOOK_TOKEN`), or the server refuses to start on a non-loopback address.

`GET /healthz` answers `ok` as soon as the server listens. It checks nothing else, so the same path serves as liveness and readiness probe, and the server is ready when the policy service is down (every hook then fails open).

The image also holds the install bundle (`/app/install`, `HOOK_INSTALL_DIR`). The CI job `build:install` runs `scripts/build-install.ts --out install-bundle` and the Dockerfile copies the result, so the image carries
the compiled client for all four platforms (`linux-x64`, `linux-arm64`, `darwin-arm64`, `darwin-x64`) and the bundle is about 184 MB. Each binary is `bun build --compile --splitting --bytecode
--format esm --minify --no-compile-autoload-dotenv --no-compile-autoload-bunfig --target bun-<os>-<arch>` with the pinned Bun, then `gzip -9` (`--platforms <list>|none` builds fewer). The darwin files get an
ad-hoc signature with a pinned `rcodesign` (`scripts/lib/sign-darwin.ts`), which needs no secret and no Apple account; it is not notarisation. The server serves only the client's platform.

CI builds the image on merge requests that touch it and, on the default branch, pushes `main-<pipeline>` and a semver tag `0.1.<pipeline>` (`IMAGE_VERSION_BASE` in `.gitlab-ci.yml`).

## Load test

`load/hook-load.js` is a [k6](https://k6.io) script that posts `PreToolUse` and `PostToolUse` payloads from 10 or 50 simulated agents for 30 seconds and
fails when a request fails, an answer is not a JSON object or the p95 latency is over 25 ms. It targets loopback TCP. See [`load/README.md`](load/README.md).

```sh
SCENARIO=agents10 mise exec k6@2.3.0 -- k6 run load/hook-load.js
```

## Endpoints

| Route | Answer |
| --- | --- |
| `POST /hook/<harness>` | The harness's response to the hook. `<harness>` is `claude`, `codex` or `opencode` |
| `POST /hook` | The same as `POST /hook/claude` |
| `GET /healthz` | Health check |
| `GET /install/manifest?os=&arch=&claude=&codex=&opencode=` | The negotiated install manifest (JSON, `schema: 2`): the transport per harness and event, and the files for this client's platform. Needs `HOOK_INSTALL_DIR` |
| `GET /install/manifest.txt?...` | The same, one record per line, for `install.sh` |
| `GET`/`HEAD /install/<path>` | A bundle file (and the old `manifest.json`) |
| anything else | `404`, or `405` for the wrong method |

`os` is `linux` or `darwin` and `arch` is `x64` or `arm64` (`install.sh` maps `uname -m`: `x86_64` and `amd64` to `x64`, `aarch64` to `arm64`); any other value means no binary. Each each harness version must look like `2.1.353` (at most 40 characters). A harness left out of
the query is left out of the answer. A bad or repeated value gives `400`. An unknown platform, or a bundle built without that platform's binary, answers `platform: null` and the shim for every event.
Admission and cache rules are those of `/install/*`. Every `/hook` answer carries `Server-Timing: total;dur=<ms>` and, when a policy was looked up, `policy;desc="hit"|"miss";dur=<ms>`.

Admission runs before the harness lookup, so an unauthenticated caller cannot learn which harnesses exist.

## Security

- **Admission.** With `HOOK_TOKEN` set, the request must carry `Authorization: Bearer <token>`. Without a token, the server listens on
  loopback only and also requires a loopback `Host` header (this stops DNS rebinding) and a JSON content type (a cross-site form
  cannot send one). A non-loopback `HOOK_HOST` without a token refuses to start.
- **What is logged.** The log is an allowlist of fields. Full payloads are logged only when `HOOK_LOG_PAYLOAD=1` is set, which you
  should not do on a shared machine.
- **Middleware runs your code.** Every path in `HOOK_MIDDLEWARE` is imported and run with the server's permissions, and a middleware
  can read the native payload, change or deny any reply, and make network calls. Name only modules you wrote or have reviewed. A layer
  that throws or times out is skipped, so it cannot stop the agent, but it still runs.
- **Reporting.** See [SECURITY.md](https://github.com/stateforge-labs/harness-kit/blob/main/SECURITY.md).

The architecture page explains the request path and the shutdown behaviour in more detail: [`docs/architecture.md`](https://github.com/stateforge-labs/harness-kit/blob/main/docs/architecture.md).
