# harness-kit

Hook events from Claude Code, Codex and OpenCode in one neutral form, with a middleware pipeline, a local hook server and the
installers that connect each harness to it.

| Package | What it ships | Runtime |
| --- | --- | --- |
| [`@stateforge-labs/harness-hooks`](packages/hooks/README.md) | Library: neutral events and replies, per-harness decode and encode, the middleware pipeline, the command shim and the OpenCode plugin | Node 22 or later (`dist/`), or Bun (sources) |
| [`@stateforge-labs/harness-hooks-server`](packages/hooks-server/README.md) | HTTP hook server (`POST /hook/<harness>`) and the installer that connects each harness to it | Bun 1.4.4 |

Install the library from npm with `npm install @stateforge-labs/harness-hooks`. The server package is not published to npm; run it from the repository.

## Install

```sh
npm install @stateforge-labs/harness-hooks
```

## Requirements

- Bun 1.4.4 for development (pinned in [`mise.toml`](mise.toml)) and for `harness-hooks-server`.
- Node 22 or later to run the built `harness-hooks` package from `dist/`.

## Quick start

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

Start the hook server on loopback and send it the same payload:

```sh
bun --filter @stateforge-labs/harness-hooks-server start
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
the same image that answers the hooks, and the command uses the gateway login the machine already has for MCP. The design is in
[ADR 0006](docs/decisions/0006-the-server-distributes-its-own-clients-and-authentik-authenticates-every-caller.md).

The bundle is not signed. The gateway checks the Authentik JWT on every download, and the manifest's sha256 values guard against a
corrupt download. The bootstrap does these steps in order, and `install.sh` is not run before step 3 passes:

1. Run the header helper (`mcp-gateway-headers <identity>` by default) to get the gateway's JWT.
2. Fetch `manifest.json` and `install.sh` from the server's install path.
3. Check the sha256 of `install.sh` against the manifest.
4. Run `install.sh`, which installs and wires each harness it finds.

The snippet is [`docs/install-bootstrap.sh`](docs/install-bootstrap.sh). Copy it into your dotfiles and run it with the gateway's hooks
URL and the identity the header helper takes. Everything after those two arguments goes to `install.sh`:

```sh
sh install-bootstrap.sh https://<gateway>/hooks <identity>           # check and print the plan; writes nothing
sh install-bootstrap.sh https://<gateway>/hooks <identity> --apply   # install and wire each harness it finds
```

It reads one optional environment variable: `HELPER` (the header helper, default `mcp-gateway-headers`). The URL must be `https`, except
`http` for `127.0.0.1` and `localhost`. The JWT is held in a private temporary directory only while the two files are fetched, and nothing
is left behind.

After the first install, `install.sh` is also at `~/.local/share/harness-hooks/current/install.sh`. Its flags:

| Flag | What it does |
| --- | --- |
| `--url <https base>` | The gateway's hooks URL (required for an install). `https` only, except loopback. Redirects are never followed. |
| `--identity <id>`, `--helper <cmd>` | The identity argument and the header helper command (default `mcp-gateway-headers`). Both are written to `client.env`. |
| `--harness claude,codex,opencode` | Wire only these harnesses. Default: the ones found on `PATH`. |
| `--apply` | Do it. Without it the script checks the manifest and prints what it would do. |
| `--check` | Compare the installed files with the manifest, report a missing runtime and Claude's plugin version. Exits non-zero on a difference. |
| `--refresh` | Fetch, check and install a newer bundle (`--apply --quiet` is what the daily refresh runs). Reads `HOOK_URL` and `HOOK_HEADERS_HELPER` from `client.env`. |
| `--rollback` | Point `current` back at the previous version (checked against its manifest first). Add `--apply` to do it. |
| `--allow-downgrade` | Accept a manifest with a lower serial than the installed one. Command line only; a refresh never does. |
| `--claude-config-dir <dir>` | Merge the Claude marketplace keys into `<dir>/settings.json`. Without it the block is printed, not written. |
| `--quiet` | Print nothing but errors. |

**Requirements on the machine:** `curl`, one of `sha256sum`, `shasum` or `openssl`, and Node 22 or later or Bun. The installer stops before it writes anything and says
which one is missing. Codex needs one approval in `/hooks` per machine, after the first install.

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

**Developer install.** From a checkout, `packages/hooks-server/scripts/install.ts claude|codex|opencode` still wires the three harnesses
to a loopback or socket server. It is the developer install, not the route to a machine without a checkout. The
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
