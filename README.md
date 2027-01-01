# harness-kit

Harness Kit supports Claude Code, Codex, Antigravity and OpenCode. Choose the package for the part of the session you own.

| Goal | Package | Runtime |
| --- | --- | --- |
| Build an interactive command, inspect a transcript or run a headless job | [`@stateforge-labs/harness-adapters`](packages/adapters/README.md) | Node 22.13+ or Bun |
| Decode hook events and run middleware | [`@stateforge-labs/harness-hooks`](packages/hooks/README.md) | Node 22+ or Bun for the library |
| Host `POST /hook/<harness>` and distribute hook clients | [`@stateforge-labs/harness-hooks-server`](packages/hooks-server/README.md) | Bun 1.4.4 from a checkout |

## Install

For interactive terminal commands, install the adapters package. It depends on the hooks library. The four CLI programs are separate installations on the machine that will run the session.

```sh
npm install @stateforge-labs/harness-adapters
```

For hook processing alone, install `@stateforge-labs/harness-hooks`. To run the hook server or develop these packages, use Bun 1.4.4 as pinned in [mise.toml](mise.toml).

## Start with a local profile

```js
import { createRuntime } from "@stateforge-labs/harness-adapters/runtime"

const runtime = createRuntime()
try {
  const client = runtime.harness("antigravity")
  if (client) {
    const plan = client.plan({ action: "start", mode: "plan" })
    if (plan.ok) console.log(plan.value.argv) // ["agy", "--mode", "plan"]
  }
} finally {
  await runtime.close()
}
```

Use [one API](packages/adapters/README.md#one-api-for-all-harnesses) to discover operations, prepare arguments and work with sessions. [The CLI reference](packages/adapters/docs/cli-reference.md) lists the commands checked for each installed version. A terminal host such as [Herdr MCP](https://github.com/stateforge-labs/herdr-mcp) selects the destination, resolves its installed executable and starts the process with the local user's settings. The host owns the address, readiness checks and any message delivery. See [interactive terminal sessions](packages/adapters/README.md#interactive-terminal-sessions) for the lightweight argument helper and [the architecture](docs/architecture.md#interactive-sessions) for the boundary between the libraries.

## Requirements

Use an interactive terminal and a configured local CLI for interactive launches. The headless and agent APIs have their own credential and engine requirements. The [agent guide](packages/adapters/docs/agent.md) lists the optional dependencies for those paths.

## Quick start

The rest of this guide covers the hook pipeline and server. Interactive launches can run independently of the hook server.

Clone the repository, then install and run the test suite:

```sh
mise install
bun install
bun run test
```

Use the library in code. This example feeds a captured Claude Code `PreToolUse` payload through the default pipeline:

```ts
import { adapters, defaultPipeline, handle } from "@stateforge-labs/harness-hooks";
import { readFileSync } from "node:fs";

const payload = JSON.parse(readFileSync("packages/hooks/fixtures/claude/PreToolUse/02-bash.json", "utf8"));
const { body } = await handle(adapters.get("claude")!, payload, defaultPipeline());
console.log(JSON.stringify(body));
```

Expected output, because the default pipeline adds no context and no decision to this event:

```text
{}
```

Start the hook server on loopback from the repository root. Run the curl command in a second terminal from the same directory.

```sh
bun run start
curl -s -X POST -H 'content-type: application/json' \
  --data-binary @packages/hooks/fixtures/claude/PreToolUse/02-bash.json \
  http://127.0.0.1:8787/hook/claude
```

Expected output:

```text
{}
```

The server prints `harness-hooks listening on 127.0.0.1:8787` when it starts. The configuration and the installers are in the
[server README](packages/hooks-server/README.md).

## Install the hook clients from the server

A machine with no checkout gets the eng hook set for Claude Code, Codex and OpenCode from one bootstrap command. The clients come from
the same image that answers the hooks. You log in with Authentik once, on the machine; after that the hooks use a local agent that holds
your token, and nothing (no helper, no identity, no token) is written to the installed files. The design is in
[ADR 0007](docs/decisions/0007-one-authentik-login-per-person-a-local-agent-holds-the-token.md), and the bundle in
[ADR 0006](docs/decisions/0006-the-server-distributes-its-own-clients-and-authentik-authenticates-every-caller.md).

**Log in once.** The bootstrap does the first login itself: it prints a verification URL and a code, you approve in a browser on any
device, and it continues. You do not run a helper and you do not copy a token. Later, when the login has expired (the refresh token lasts
30 days), a hook says `harness-hooks: not logged in; run 'harness-hooks login'` once per session, and that command logs you in again. When a login
would not help (the agent cannot be started, the identity provider is down, `HOOK_URL` is not https) the hook says
`harness-hooks: login unavailable (<reason>)` instead:

```sh
harness-hooks login            # device flow: prints a URL and a code
harness-hooks login --browser  # authorization code with PKCE; opens a local callback on 127.0.0.1
harness-hooks status           # logged in as <user>, token valid for <n> min; exit 1 when not logged in
harness-hooks logout           # deletes the stored refresh token and stops the agent
```

Until you log in the hooks do nothing and never block a session. The access token is held in memory by the agent; the refresh token is in
the OS keyring when one works, and otherwise in a file that only you can read (`$XDG_CONFIG_HOME/harness-hooks/refresh-token`, mode 0600).
The token is sent only to an `https` gateway URL (or `http` on `127.0.0.1`, `localhost` or `[::1]`); any other `HOOK_URL` gets no token.

**Environment.** The clients read the process environment, and `client.env` only for `HOOK_URL`, `HOOK_AUTH_ISSUER`, `HOOK_AUTH_CLIENT_ID`,
`HOOK_AUTH_SCOPE`, `HOOK_RUNTIME` (shim path only), `HOOK_BIN` (binary path only), `HOOK_SHIM_ENV_HEADERS`, `HOOK_SHIM_TIMEOUT_MS` and `HOOK_PLUGIN_TIMEOUT_MS`. The process environment wins, so do not
set client variables in a project-level settings `env` block. `HOOK_AGENT_ENTRY`, `HOOK_AUTH_POLL_SCALE`, `HOOK_KEYRING_TOOL`,
`HOOK_REPORT_LOGIN_WAIT` (the binary prints how long the agent made the hook wait for the login) are test seams and do nothing unless `HOOK_TEST_SEAMS=1` is set too; never set any of them, or `HOOK_HEADERS_HELPER`, in a shared file
([ADR 0007](docs/decisions/0007-one-authentik-login-per-person-a-local-agent-holds-the-token.md#environment-what-the-clients-read-and-the-test-seams)).
A relative `XDG_RUNTIME_DIR` is ignored.

The bundle is not signed. The gateway checks the Authentik JWT on every download, and the manifest's sha256 values guard against a
corrupt download. The bootstrap does these steps in order, and `install.sh` is not run before step 4 passes:

1. Log in with the device flow (`harness-hooks login`), if there is no login yet.
2. Fetch the manifest (`/install/manifest.txt?os=&arch=`; `manifest.json` from an older server) and `install.sh` from the server's install path, with the access token.
3. Check the sha256 of `install.sh` against the manifest.
4. Run `install.sh --login-file <file>`, which asks the server which transport each hook event should use, installs, wires each harness it finds, and stores the first login with the agent.

The snippet is [`docs/install-bootstrap.sh`](docs/install-bootstrap.sh). Copy it into your dotfiles and run it with the gateway's hooks
URL and the Authentik issuer. Everything after those two arguments goes to `install.sh`:

```sh
sh install-bootstrap.sh https://<gateway>/hooks --issuer https://<authentik>/application/o/mcp-gateway/           # says what --apply would do; no login, no request, writes nothing
sh install-bootstrap.sh https://<gateway>/hooks --issuer https://<authentik>/application/o/mcp-gateway/ --apply   # install and wire each harness it finds
```

It reads one optional environment variable: `HOOK_AUTH_SCOPE` (the scopes asked, default `openid profile email offline_access`); `--client-id <id>`
sets the OAuth client id (default `mcp-gateway`). The URL must be `https`, except `http` for `127.0.0.1` and `localhost`. The login response is held in
a private temporary directory only until `install.sh` has stored it, and nothing is left behind.

After the first install, `install.sh` is also at `~/.local/share/harness-hooks/current/install.sh`. Its flags:

| Flag | What it does |
| --- | --- |
| `--url <https base>` | The gateway's hooks URL (required for an install). `https` only, except loopback. Redirects are never followed. |
| `--issuer <url>` | The Authentik issuer, ending in `/` (for example `https://<authentik>/application/o/mcp-gateway/`). Required. Written to `client.env` as `HOOK_AUTH_ISSUER`. |
| `--client-id <id>` | The OAuth client id. Default `mcp-gateway`. Written to `client.env`. |
| `--login-file <file>` | Store a login from a 0600 file with `{"access_token","refresh_token","expires_in"}`, then delete the file (the bootstrap uses this). |
| `--harness claude,codex,opencode,antigravity` | Wire only these harnesses. Default: the ones found on `PATH`. |
| `--apply` | Do it. Without it the script checks the manifest and prints what it would do. |
| `--check` | Compare the installed files with the manifest, report a missing binary or runtime, and Claude's plugin version. Exits non-zero on a difference. |
| `--refresh` | Fetch, check and install a newer bundle (`--apply --quiet` is what the daily refresh runs). Reads `HOOK_URL` and `HOOK_AUTH_ISSUER` from `client.env`, and gets its token from the agent. |
| `--rollback` | Point `current` back at the previous version (checked against its manifest first). Add `--apply` to do it. |
| `--allow-downgrade` | Accept a manifest with a lower serial than the installed one. Command line only; a refresh never does. |
| `--claude-config-dir <dir>` | Merge the Claude marketplace keys into `<dir>/settings.json`. Without it the block is printed, not written. |
| `--quiet` | Print nothing but errors. |

**Requirements on the machine.** On the four platforms with a compiled client (`linux-x64`, `linux-arm64`, `darwin-arm64`, `darwin-x64`):
`sh`, `curl`, `gzip` and one of `sha256sum`, `shasum` or `openssl`. No Node, no Bun. On any other platform, with a server that has no binary for it, or
for a harness version older than the matrix rows, the installer falls back to the shim, which also needs Node 22 or later or Bun (`HOOK_RUNTIME`). The installer
stops before it writes anything and says which tool is missing. Codex needs one approval in `/hooks` per machine, after the first install.

**Transports.** `install.sh` detects the OS, the CPU and the version of each harness it finds (`claude --version`, `codex --version`,
`opencode --version` and `agy --version`) and asks `GET /install/manifest.txt?os=<linux|darwin>&arch=<x64|arm64>&claude=<v>&codex=<v>&opencode=<v>&antigravity=<v>`. The server picks one
transport per event from the capability matrix ([`packages/hooks/src/capabilities/matrix.ts`](packages/hooks/src/capabilities/matrix.ts): one row per harness and
event, with its doc source, the version it was checked on, how the token gets in, its failure behaviour and its measured latency). It answers only with
the files this client needs, each with sha256 and size (the binary is gzip, with the sha256 of the unpacked file too).

| Harness | Events | Transport | Warm p50 / p95 |
| --- | --- | --- | --- |
| Claude Code | `SubagentStart`, `PreToolUse`, `PostToolUse`, `SubagentStop` | `aot`: the compiled client as a command | ~15 / ~21 ms (derived) |
| Claude Code | `SessionStart` | `aot`: the compiled client as a command | ~16 / ~22 ms (derived) |
| Codex | every event | `aot` | ~15 / ~21 ms (derived) |
| Antigravity | six events from `SessionStart` to `Stop` | `aot` when negotiated, otherwise `shim` | unmeasured |
| OpenCode | its plugin hooks | `plugin`: the in-process plugin, unchanged | ~4 / ~8 ms (derived) |
| any | any event, when there is no binary for the platform or the harness is older than the row | `shim`: `run-shim.sh` and a runtime (last resort) | 61-64 / 70-86 ms (measured) |

The matrix is the only place that holds harness facts: the server chooses from it, and `install.sh` follows the answer. `install.sh --refresh` (started daily at `SessionStart`) detects the versions again and
re-negotiates: a changed harness version, a new matrix or a new serial gives new files and new hook files. The query it sent is in `$STATE/negotiated`.

**What `install.sh` writes** (`$STATE` is `~/.local/share/harness-hooks`, `$CONF` is `${XDG_CONFIG_HOME:-~/.config}/harness-hooks`):

- `$STATE/versions/<serial>/`, with `bin/harness-hooks` (the compiled client, also linked as `~/.local/bin/harness-hooks`), and the `current` and `previous` links.
- For Antigravity, the installer manages the single `harness-hooks` entry in `~/.gemini/config/hooks.json` and records its last render in `$STATE/rendered/antigravity-hooks.json`. Other entries and project hooks stay untouched. A conflicting entry requires review.
- `$STATE/rendered/claude-marketplace/` (directory 0700, files 0600): the Claude plugin, built per user for the transports chosen. It is per user (it names the binary's path), so it
  is not part of the bundle. Its version is `<bundle version>-<12 hex of the hooks file's sha256>`, so Claude reloads it when the hooks change.
- In `client.env`, `HOOK_BIN` (the installed binary).
- `$CODEX_HOME/hooks.json` for Codex, and the unchanged OpenCode plugin.

The first release's registered path, `$STATE/current/claude-marketplace`, keeps being loaded by Claude Code for one more session start after the settings change (measured), so the two files that the render changes are also written there (build beside, rename in place): that start runs the same prebuilt commands, and the path is never missing. The bundle's own template is kept as `claude-template/` next to it.

A Claude settings entry that points at `$STATE/current/claude-marketplace` (what an install before G13 wrote) is moved to the rendered marketplace on the next
install or refresh. Any other `harness-hooks` entry is left alone and the block is printed.

**The agent.** The agent (`harness-hooks agent`, started by the OS on the first connection, or by the first hook that finds it down) holds the token and one kept-alive connection to the
gateway. Every Claude Code and Codex hook is the compiled client as a command; it reaches the agent over the agent's 0600 unix socket (op `hook`). The agent opens no TCP port (ADR 0008).
The token never leaves the agent, and only the agent sends it, to an https gateway or loopback. A cold first hook (the agent was stopped) may wait up to 1 s, counted from the agent's start, for the login; if the token is not there by then the hook answers `{}`, as a hook of a client that fails open does. The wait is min(the end of the 1 s window, half the hook timeout), so with `HOOK_SHIM_TIMEOUT_MS=1200` it is at most 600 ms; a hook that arrives in the last 110 ms of the window still gets 110 ms. A client that fails closed waits up to the hook timeout and then denies.

**Fail open.** `aot`: the client
always exits 0 with `{}` (or the fail-closed answer with `HOOK_SHIM_FAIL=closed`), and prints the once-per-session "not logged in" notice. If the agent is
down it starts it, and if that fails it makes one direct call itself with the stored login. `shim`: as before. Every hook answer from the server carries
`Server-Timing: total;dur=<ms>`, plus `policy;desc="hit"|"miss";dur=<ms>` when a policy was looked up.

**Rollback.** Either release the old code as a new tag, which gets a higher serial, so every machine moves forward to it; or run
`install.sh --rollback` on one machine to restore the previous version. Serials only go up on the server, so a rollback on the server
is a new release.

**Claude Code settings.** `install.sh` never writes `~/.claude/settings.json` by default. It prints the `extraKnownMarketplaces` and
`enabledPlugins` JSON for you to put in your dotfiles. It writes Claude settings only with `--claude-config-dir <dir>`, and then only into
`<dir>/settings.json` when that file is absent or a regular file without those keys. A symlinked settings file is never touched.

**Trust boundary.** The bundle is not signed. The gateway's JWT check is the only authentication, and it covers every download. The
manifest's sha256 and size values catch a corrupt or truncated download, and a serial lower than the installed one is refused (unless
`--allow-downgrade`). They are not a defence against a compromised server, cluster, registry, repository or CI pipeline: the manifest and the
files come from the same place, so any of them can serve any client to a machine that installs or refreshes next. This is accepted for a
one-operator lab. The hooks-server to OHS leg has no login: hooks-server forwards the
person's identity (the headers the gateway wrote) with the plain caller name `x-eng-internal-caller: hooks-server`, and sends no token, no
`authorization` header and no static secret; `HOOK_POLICY_TOKEN` is refused at start. Details: [ADR 0006](docs/decisions/0006-the-server-distributes-its-own-clients-and-authentik-authenticates-every-caller.md).

**Developer install.** From a checkout, build a bundle with `packages/hooks-server/scripts/build-install.ts --out <dir>` and run its `install.sh`, as on any machine (ADR 0008). Use `packages/hooks-server/scripts/install.ts service` for the local user unit. Its per-harness subcommands exit 1. The bundled `install.sh --harness` accepts `claude`, `codex`, `opencode` and `antigravity`. Use `--harness antigravity` to preview the hook configuration for an installed `agy`. Add `--apply` to install it. A preview can download verified files into temporary storage and leaves the user profile unchanged. The
[server README](packages/hooks-server/README.md) has its flags.

## Documentation

- [Architecture](docs/architecture.md): request path, middleware order, log and shutdown behaviour, configuration.
- [Decisions](docs/decisions/): architecture decision records, from the first (library layers) to the install bundle and Authentik.
- [Library README](packages/hooks/README.md) and [server README](packages/hooks-server/README.md): exports, installers, environment variables.

## Contributing, security and support

- [CONTRIBUTING.md](CONTRIBUTING.md): development setup, scripts, layout and how changes are reviewed.
- [SECURITY.md](SECURITY.md): how to report a vulnerability. Do not open a public issue for one.
- [SUPPORT.md](SUPPORT.md): where to ask questions and report bugs.
- [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md): expected behaviour in project spaces.
- [CHANGELOG.md](CHANGELOG.md): what changed in each release.

## License

MIT. See [LICENSE](LICENSE).
